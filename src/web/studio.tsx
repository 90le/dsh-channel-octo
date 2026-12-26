/**
 * Unified 4-view Octo Studio root component (lazy-loaded chunk: dist/client/studio.js + studio.css).
 */
import './styles/tokens.css'
import { useEffect, useMemo, useState } from 'react'
import type {
  AccountSummary,
  EcoCliStatus,
  OverviewResponse,
} from '../contracts/index.ts'
import { errorText, makeTranslator, type Lang } from './i18n/index.ts'
import { createApiClient, type ApiClient } from './store/api-client.ts'
import {
  StudioStore,
  selectAccountsList,
  selectConversationsList,
  selectKpiTotals,
} from './store/sse-store.ts'
import { useQuery, useStudioState } from './store/hooks.ts'
import { Badge, Button, Notice, OctoMark, Pill } from './components/Primitives.tsx'
import { AccountModal } from './components/AccountModal.tsx'
import { OverviewView, type StudioTab } from './views/OverviewView.tsx'
import { BotsRulesView } from './views/BotsRulesView.tsx'
import { ProactiveView } from './views/ProactiveView.tsx'
import { OpsEcoView } from './views/OpsEcoView.tsx'

export interface StudioProps {
  readonly data?: OverviewResponse
  readonly lang: Lang
  readonly store?: StudioStore
  readonly api?: ApiClient
  readonly initialTab?: StudioTab
  readonly onOpenSession?: (sessionId: string) => void
  readonly getSessionTitle?: (sessionId: string) => string | undefined
  readonly onRefresh?: () => Promise<void> | void
}

export function OctoStudio({
  data,
  lang,
  store: externalStore,
  api: externalApi,
  initialTab = 'overview',
  onOpenSession,
  getSessionTitle,
  onRefresh,
}: StudioProps) {
  const t = useMemo(() => makeTranslator(lang), [lang])
  const api = useMemo(() => externalApi ?? createApiClient(), [externalApi])
  const internalStore = useMemo(
    () => externalStore ?? new StudioStore(data),
    [externalStore],
  )

  useEffect(() => {
    if (!externalStore && data) {
      internalStore.hydrate(data)
    }
  }, [externalStore, internalStore, data])

  const state = useStudioState(internalStore)
  const [tab, setTab] = useState<StudioTab>(initialTab)
  const [activeAccountId, setActiveAccountId] = useState('')
  const [modalOpen, setModalOpen] = useState(false)
  const [editingAccount, setEditingAccount] = useState<AccountSummary | null>(null)
  const [ecoOverride, setEcoOverride] = useState<EcoCliStatus | undefined>(undefined)

  const accounts = useMemo(() => selectAccountsList(state), [state.accountIds, state.accountsById])
  const conversations = useMemo(() => selectConversationsList(state), [state.conversationIds, state.conversationsById])
  const kpis = useMemo(() => selectKpiTotals(state), [state.accountIds, state.accountsById])

  const activeAccount = useMemo(
    () => accounts.find((acc) => acc.id === activeAccountId) ?? accounts[0],
    [accounts, activeAccountId],
  )

  useEffect(() => {
    if (accounts.length > 0 && !accounts.some((a) => a.id === activeAccountId)) {
      setActiveAccountId(accounts[0]!.id)
    }
  }, [accounts, activeAccountId])

  const optionsQuery = useQuery(
    (signal) => api.fetchAccountOptions(signal),
    [state.accountRevision],
    { enabled: state.canManage },
  )

  const ecoQuery = useQuery(
    (signal) => api.fetchEcoCliStatus(false, signal),
    [],
    { enabled: true },
  )

  const ecoStatus = ecoOverride ?? ecoQuery.data

  const handleRefresh = async () => {
    if (onRefresh) {
      await onRefresh()
    } else {
      await internalStore.refresh(api, { force: true })
    }
    optionsQuery.reload()
    ecoQuery.reload()
  }

  const openAddBot = () => {
    setEditingAccount(null)
    setModalOpen(true)
  }

  const openEditBot = (account: AccountSummary) => {
    setEditingAccount(account)
    setModalOpen(true)
  }

  const tabs: ReadonlyArray<{ readonly id: StudioTab; readonly label: string; readonly badge?: number }> = [
    { id: 'overview', label: t('tabOverview') },
    { id: 'bots', label: t('tabBots'), badge: accounts.length || undefined },
    { id: 'proactive', label: t('tabProactive') },
    { id: 'ops', label: t('tabOps'), badge: kpis.reviewCount || undefined },
  ]

  const liveBadge = state.sseState === 'open'
    ? { tone: 'good' as const, label: t('liveConnected') }
    : state.sseState === 'connecting'
      ? { tone: 'accent' as const, label: t('liveConnecting') }
      : { tone: 'neutral' as const, label: t('liveOffline') }

  return (
    <div className="dsho-v3-studio" data-octo-studio="v3">
      <div className="dsho-v3-shell">
        <header className="dsho-v3-header">
          <div className="dsho-v3-brand">
            <div className="dsho-v3-logo"><OctoMark size={20} /></div>
            <div>
              <div className="dsho-v3-brand-title">
                <h1>{t('appTitle')}</h1>
                <Badge tone={liveBadge.tone}>{liveBadge.label}</Badge>
              </div>
              <p className="dsho-v3-subtitle">{t('appSubtitle')}</p>
            </div>
          </div>

          <div className="dsho-v3-header-actions">
            {accounts.length > 1 && (
              <select
                className="dsho-v3-bot-select"
                aria-label={t('activeBot')}
                value={activeAccount?.id ?? ''}
                onChange={(event) => setActiveAccountId(event.target.value)}
              >
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>{acc.label}</option>
                ))}
              </select>
            )}
            <Button size="sm" onClick={() => void handleRefresh()}>
              {t('refresh')}
            </Button>
            {state.canManage && (
              <Button size="sm" variant="primary" disabled={!state.credentialAvailable} onClick={openAddBot}>
                + {t('addBot')}
              </Button>
            )}
          </div>
        </header>

        <nav className="dsho-v3-tabs" role="tablist" aria-label={t('navLabel')}>
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className="dsho-v3-tab"
              onClick={() => setTab(item.id)}
            >
              <span>{item.label}</span>
              {item.badge !== undefined && (
                <Pill tone={item.id === 'ops' && kpis.reviewCount > 0 ? 'warn' : 'neutral'}>
                  {item.badge}
                </Pill>
              )}
            </button>
          ))}
        </nav>

        {!state.canManage && <Notice tone="info">{t('readOnlyNotice')}</Notice>}
        {state.canManage && !state.credentialAvailable && (
          <Notice tone="warn">{t('credentialUnavailableNotice')}</Notice>
        )}
        {state.error && (
          <Notice
            tone="bad"
            action={<Button size="sm" onClick={() => void handleRefresh()}>{t('refresh')}</Button>}
          >
            {errorText(t, state.error)}
          </Notice>
        )}
        {state.stale && !state.error && (
          <Notice
            tone="warn"
            action={<Button size="sm" onClick={() => void handleRefresh()}>{t('refresh')}</Button>}
          >
            {t('staleNotice')}
          </Notice>
        )}

        <main role="tabpanel">
          {tab === 'overview' && (
            <OverviewView
              t={t}
              accounts={accounts}
              conversations={conversations}
              kpis={kpis}
              ecoStatus={ecoStatus}
              canManage={state.canManage && state.credentialAvailable}
              onNavigate={setTab}
              onAddBot={openAddBot}
              onOpenSession={onOpenSession}
              getSessionTitle={getSessionTitle}
            />
          )}

          {tab === 'bots' && (
            <BotsRulesView
              t={t}
              api={api}
              accounts={accounts}
              activeAccount={activeAccount}
              revision={state.accountRevision}
              options={optionsQuery.data}
              canManage={state.canManage}
              onSelectAccount={setActiveAccountId}
              onAddBot={openAddBot}
              onEditBot={openEditBot}
              onRefresh={handleRefresh}
            />
          )}

          {tab === 'proactive' && (
            <ProactiveView
              t={t}
              api={api}
              account={activeAccount}
              canManage={state.canManage}
            />
          )}

          {tab === 'ops' && (
            <OpsEcoView
              t={t}
              lang={lang}
              api={api}
              accounts={accounts}
              activeAccount={activeAccount}
              server={state.server}
              revision={state.accountRevision}
              ecoStatus={ecoStatus}
              canManage={state.canManage}
              onEcoUpdated={setEcoOverride}
              onRefresh={handleRefresh}
            />
          )}
        </main>
      </div>

      <AccountModal
        open={modalOpen}
        t={t}
        api={api}
        account={editingAccount}
        revision={state.accountRevision}
        options={optionsQuery.data}
        onClose={() => setModalOpen(false)}
        onSaved={handleRefresh}
      />
    </div>
  )
}

export interface StudioAppOptions {
  readonly store: StudioStore
  readonly api?: ApiClient
  readonly getLang: () => Lang
  readonly onOpenSession?: (sessionId: string) => void
  readonly getSessionTitle?: (sessionId: string) => string | undefined
  readonly initialTab?: StudioTab
}

export function createStudioApp(options: StudioAppOptions) {
  const api = options.api ?? createApiClient()
  return function ConnectedOctoStudio() {
    const lang = options.getLang()
    return (
      <OctoStudio
        lang={lang}
        store={options.store}
        api={api}
        initialTab={options.initialTab}
        onOpenSession={options.onOpenSession}
        getSessionTitle={options.getSessionTitle}
        onRefresh={() => options.store.refresh(api, { force: true })}
      />
    )
  }
}
