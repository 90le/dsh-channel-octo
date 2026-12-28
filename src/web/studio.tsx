/**
 * Unified 4-view Octo Studio root component (lazy-loaded chunk: dist/client/studio.js + studio.css).
 */
import './styles/tokens.css'
import './styles/workbench.css'
import { CompareBots } from './components/CompareBots.tsx'
import { AccessCheck, BotList, Directory, Summary, type SettingPage } from './components/RobotPanels.tsx'

import { useEffect, useMemo, useRef, useState } from 'react'
import type { AccountSummary, EcoCliStatus, OverviewResponse } from '../contracts/index.ts'
import { errorText, makeTranslator, type Lang } from './i18n/index.ts'
import { createApiClient, type ApiClient } from './store/api-client.ts'
import { StudioStore, selectAccountsList, selectConversationsList, selectKpiTotals } from './store/sse-store.ts'
import { useQuery, useStudioState } from './store/hooks.ts'
import { Badge, Button, Modal, Notice, OctoMark, Pill } from './components/Primitives.tsx'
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
  const internalStore = useMemo(() => externalStore ?? new StudioStore(data), [externalStore])

  useEffect(() => {
    if (!externalStore && data) {
      internalStore.hydrate(data)
    }
  }, [externalStore, internalStore, data])

  const state = useStudioState(internalStore)
  const [tab, setTab] = useState<StudioTab>(initialTab)
  const [page, setPage] = useState<SettingPage | null>(null)
  const [switching, setSwitching] = useState(false)
  const [global, setGlobal] = useState(false)

  const [activeAccountId, setActiveAccountId] = useState('')
  const [modalOpen, setModalOpen] = useState(false)
  const [editingAccount, setEditingAccount] = useState<AccountSummary | null>(null)
  const [ecoOverride, setEcoOverride] = useState<EcoCliStatus | undefined>(undefined)

  const accounts = useMemo(() => selectAccountsList(state), [state.accountIds, state.accountsById])
  const conversations = useMemo(
    () => selectConversationsList(state),
    [state.conversationIds, state.conversationsById],
  )
  const activeAccount = useMemo(
    () => accounts.find((acc) => acc.id === activeAccountId) ?? accounts[0],
    [accounts, activeAccountId],
  )

  useEffect(() => {
    if (accounts.length > 0 && !accounts.some((a) => a.id === activeAccountId)) {
      dirty.current.clear()
      setPage(null)
      setModalOpen(false)
      setActiveAccountId(accounts[0]!.id)
    }
  }, [accounts, activeAccountId])

  const kpis = useMemo(
    () => selectKpiTotals({ ...state, accountIds: activeAccount ? [activeAccount.id] : [] }),
    [activeAccount],
  )
  const dirty = useRef(new Set<string>())
  const changed = (group: string, value: boolean) => {
    if (value) dirty.current.add(group)
    else dirty.current.delete(group)
  }
  const leave = () => {
    if (dirty.current.size && !window.confirm(t('discardDraft'))) return false
    dirty.current.clear()
    return true
  }
  const navigate = (next: StudioTab) => {
    if (!leave()) return
    setGlobal(false)
    setPage(null)
    setTab(next)
  }
  const choose = (id: string) => {
    setSwitching(false)
    if (id === activeAccountId || !leave()) return
    setModalOpen(false)
    setActiveAccountId(id)
    setPage(null)
    setGlobal(false)
  }
  const settings = (p: SettingPage) => {
    if (!leave()) return
    setGlobal(false)
    setTab('bots')
    setPage(p)
  }
  const openGlobal = () => {
    if (leave()) {
      setPage(null)
      setGlobal(true)
    }
  }
  const optionsQuery = useQuery((signal) => api.fetchAccountOptions(signal), [state.accountRevision], {
    enabled: state.canManage,
  })

  const ecoQuery = useQuery((signal) => api.fetchEcoCliStatus(false, signal), [], { enabled: true })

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
    if (dirty.current.size) {
      window.alert(t('caution'))
      return
    }
    setEditingAccount(null)
    setModalOpen(true)
  }

  const openEditBot = (account: AccountSummary) => {
    if (dirty.current.size) {
      window.alert(t('caution'))
      return
    }
    setEditingAccount(account)
    setModalOpen(true)
  }

  const tabs: ReadonlyArray<{
    readonly id: StudioTab
    readonly label: string
    readonly badge?: number | string
  }> = [
    { id: 'overview', label: t('tabOverview') },
    { id: 'bots', label: t('config') },
    { id: 'proactive', label: t('push') },
    { id: 'ops', label: t('diagnose'), badge: kpis.reviewCount ? kpis.reviewCountLabel : undefined },
  ]

  const liveBadge =
    state.sseState === 'open'
      ? { tone: 'good' as const, label: t('liveConnected') }
      : state.sseState === 'connecting'
        ? { tone: 'accent' as const, label: t('liveConnecting') }
        : { tone: 'neutral' as const, label: t('liveOffline') }

  return (
    <div className="dsho-v3-studio" data-octo-studio="v3">
      <div className="dsho-v3-shell">
        <header className="dsho-v3-header">
          <div className="dsho-v3-brand">
            <div className="dsho-v3-logo">
              <OctoMark size={20} />
            </div>
            <div>
              <div className="dsho-v3-brand-title">
                <h1>{t('appTitle')}</h1>
                <Badge tone={liveBadge.tone}>{liveBadge.label}</Badge>
              </div>
            </div>
          </div>

          <div className="dsho-v3-header-actions">
            <Button size="sm" onClick={openGlobal}>
              {t('global')}
            </Button>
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

        <div className="oc-layout">
          {accounts.length > 0 && (
            <aside className="oc-side dsho-v3-card">
              <BotList t={t} accounts={accounts} selected={activeAccount?.id} choose={choose} />
            </aside>
          )}
          <div className="oc-content">
            {activeAccount && (
              <div className="oc-identity">
                <button className="oc-current" onClick={() => setSwitching(true)} aria-label={t('switchBot')}>
                  <span className="oc-mark">
                    <OctoMark size={29} />
                  </span>
                  <span>
                    <strong>{activeAccount.label} ⌄</strong>
                    <small>
                      {t(`status_${activeAccount.status}`)} · {activeAccount.model || t('defaults')}
                    </small>
                  </span>
                </button>
                <Button size="sm" onClick={() => settings('manage')}>
                  {t('manage')}
                </Button>
              </div>
            )}
            <nav className="dsho-v3-tabs" role="tablist" aria-label={t('navLabel')}>
              {tabs.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={!global && tab === item.id}
                  className="dsho-v3-tab"
                  onClick={() => navigate(item.id)}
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
                action={
                  <Button size="sm" onClick={() => void handleRefresh()}>
                    {t('refresh')}
                  </Button>
                }
              >
                {errorText(t, state.error)}
              </Notice>
            )}
            {state.stale && !state.error && (
              <Notice
                tone="warn"
                action={
                  <Button size="sm" onClick={() => void handleRefresh()}>
                    {t('refresh')}
                  </Button>
                }
              >
                {t('staleNotice')}
              </Notice>
            )}

            <main role="tabpanel" key={global ? 'global' : [activeAccount?.id, tab, page].join(':')}>
              {global && (
                <div className="dsho-v3-row-between">
                  <strong>{t('global')}</strong>
                  <Button onClick={() => setGlobal(false)}>{t('close')}</Button>
                </div>
              )}
              {global && state.canManage && (
                <CompareBots t={t} accounts={accounts} api={api} refresh={handleRefresh} />
              )}
              {!global && tab === 'overview' && activeAccount && (
                <Summary account={activeAccount} t={t} open={settings} diagnose={() => navigate('ops')} />
              )}
              {!global && (tab === 'overview' || !activeAccount) && (
                <OverviewView
                  t={t}
                  accounts={activeAccount ? [activeAccount] : []}
                  conversations={conversations.filter((c) => c.accountId === activeAccount?.id)}
                  kpis={kpis}
                  ecoStatus={ecoStatus}
                  canManage={state.canManage && state.credentialAvailable}
                  onNavigate={navigate}
                  onGlobal={openGlobal}
                  onAddBot={openAddBot}
                  onOpenSession={onOpenSession}
                  getSessionTitle={getSessionTitle}
                />
              )}
              {!global && tab === 'bots' && activeAccount && (
                <>
                  {!page && <Directory account={activeAccount} t={t} open={settings} />}
                  {page && (
                    <>
                      <div className="dsho-v3-row-between">
                        <Button variant="ghost" onClick={() => navigate('bots')}>
                          ‹ {t('backSettings')}
                        </Button>
                        <strong>{t(page)}</strong>
                        {state.canManage && (
                          <Button onClick={() => openEditBot(activeAccount)}>{t('fullEdit')}</Button>
                        )}
                      </div>
                      {optionsQuery.error && <Notice tone="warn">{errorText(t, optionsQuery.error)}</Notice>}
                      {page !== 'manage' && page !== 'channels' && state.canManage && (
                        <AccountModal
                          key={activeAccount.id + page + (page === 'filesTitle' ? activeAccount.cwd : '')}
                          open
                          onDirty={(value) => changed('account', value)}
                          t={t}
                          api={api}
                          account={activeAccount}
                          section={page}
                          revision={state.accountRevision}
                          options={optionsQuery.data}
                          onSaved={handleRefresh}
                          onClose={() => setPage(null)}
                        />
                      )}
                      {page === 'people' && (
                        <AccessCheck key={'check' + activeAccount.id} account={activeAccount} t={t} />
                      )}
                      {(page === 'manage' ||
                        page === 'behavior' ||
                        page === 'channels' ||
                        (page === 'people' && activeAccount.botKind !== 'app')) && (
                        <BotsRulesView
                          key={page}
                          panel={page}
                          onDirty={(value) => changed('rules', value)}
                          t={t}
                          api={api}
                          accounts={[activeAccount]}
                          activeAccount={activeAccount}
                          revision={activeAccount.revision ?? state.accountRevision}
                          options={optionsQuery.data}
                          canManage={state.canManage}
                          onSelectAccount={choose}
                          onAddBot={openAddBot}
                          onEditBot={openEditBot}
                          onRefresh={handleRefresh}
                        />
                      )}
                    </>
                  )}
                </>
              )}
              {!global && tab === 'proactive' && activeAccount && (
                <ProactiveView
                  key={activeAccount.id}
                  onDirty={(value) => changed('push', value)}
                  t={t}
                  api={api}
                  account={activeAccount}
                  canManage={state.canManage}
                />
              )}
              {(global || (tab === 'ops' && activeAccount)) && (
                <OpsEcoView
                  scope={global ? 'global' : 'bot'}
                  t={t}
                  lang={lang}
                  api={api}
                  accounts={accounts}
                  activeAccount={global ? undefined : activeAccount}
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
        </div>
      </div>
      {switching && (
        <Modal open title={t('switchBot')} closeLabel={t('close')} onClose={() => setSwitching(false)}>
          <BotList t={t} accounts={accounts} selected={activeAccount?.id} choose={choose} />
        </Modal>
      )}
      {modalOpen && state.canManage && (
        <AccountModal
          key={editingAccount?.id ?? 'new'}
          open={modalOpen}
          t={t}
          api={api}
          account={editingAccount}
          revision={state.accountRevision}
          options={optionsQuery.data}
          onClose={() => setModalOpen(false)}
          onSaved={async (savedId) => {
            await handleRefresh()
            if (savedId) {
              choose(savedId)
              navigate('overview')
            }
          }}
        />
      )}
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
