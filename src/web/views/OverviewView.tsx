import { useEffect, useState } from 'react'
import type { AccountSummary, ConversationSummary, EcoCliStatus } from '../../contracts/index.ts'
import type { I18nKey, Translator } from '../i18n/index.ts'
import type { KpiTotals } from '../store/sse-store.ts'
import {
  Badge,
  Button,
  EmptyState,
  Notice,
  Pill,
  SectionHeader,
  StatCard,
  StepItem,
} from '../components/Primitives.tsx'
import { VirtualList } from '../components/VirtualList.tsx'
import { channelTypeLabel } from '../components/ChannelPicker.tsx'

export type StudioTab = 'overview' | 'bots' | 'proactive' | 'ops'

const SLASH_COMMANDS: ReadonlyArray<{ readonly cmd: string; readonly descKey: I18nKey }> = [
  { cmd: '/help', descKey: 'cmd_help' },
  { cmd: '/status', descKey: 'cmd_status' },
  { cmd: '/new', descKey: 'cmd_new' },
  { cmd: '/stop', descKey: 'cmd_stop' },
  { cmd: '/compact', descKey: 'cmd_compact' },
  { cmd: '/rules', descKey: 'cmd_rules' },
  { cmd: '/tools', descKey: 'cmd_tools' },
  { cmd: '/model', descKey: 'cmd_model' },
]

function convTone(state?: ConversationSummary['state']): 'good' | 'warn' | 'bad' | 'accent' | 'neutral' {
  if (state === 'running' || state === 'sending' || state === 'ready' || state === 'queued') return 'accent'
  if (state === 'review' || state === 'waiting') return 'warn'
  if (state === 'sent') return 'good'
  if (state === 'stopped') return 'bad'
  return 'neutral'
}

export interface OverviewViewProps {
  readonly t: Translator
  readonly accounts: readonly AccountSummary[]
  readonly conversations: readonly ConversationSummary[]
  readonly kpis: KpiTotals
  readonly ecoStatus?: EcoCliStatus
  readonly canManage: boolean
  readonly onNavigate: (tab: StudioTab) => void
  readonly onAddBot: () => void
  readonly onOpenSession?: (sessionId: string) => void
  readonly getSessionTitle?: (sessionId: string) => string | undefined
}

export function OverviewView({
  t,
  accounts,
  conversations,
  kpis,
  ecoStatus,
  canManage,
  onNavigate,
  onAddBot,
  onOpenSession,
  getSessionTitle,
}: OverviewViewProps) {
  const step1Done = accounts.length > 0
  const step2Done = accounts.some((a) => a.config !== null)
  const step3Done = ecoStatus?.available === true
  const allReady = step1Done && step2Done && step3Done

  const [guideOpen, setGuideOpen] = useState(!allReady)
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null)

  useEffect(() => {
    if (allReady) setGuideOpen(false)
  }, [allReady])

  const handleCopy = async (cmd: string) => {
    try {
      await navigator.clipboard?.writeText(cmd)
    } catch {
      // Clipboard may be unavailable in restricted contexts; still give transient feedback.
    }
    setCopiedCmd(cmd)
    window.setTimeout(() => {
      setCopiedCmd((prev) => (prev === cmd ? null : prev))
    }, 1500)
  }

  const speedLabel = kpis.avgTtftMs !== null ? `${kpis.avgTtftMs} ms` : '—'
  const speedSub = kpis.p95TtftMs !== null
    ? t('kpiSpeedSub', { p95: `${kpis.p95TtftMs} ms` })
    : t('kpiSpeedEmpty')

  return (
    <div className="dsho-v3-view">
      {/* Real 24h KPI grid */}
      <div className="dsho-v3-kpi-grid">
        <StatCard
          label={t('kpiBots')}
          value={kpis.onlineBots}
          sub={t('kpiBotsSub', { total: kpis.totalBots })}
          tone={kpis.onlineBots > 0 ? 'good' : 'neutral'}
          onClick={() => onNavigate('bots')}
        />
        <StatCard
          label={t('kpiTurns')}
          value={kpis.turnsTotal}
          sub={t('kpiTurnsSub')}
          tone="accent"
        />
        <StatCard
          label={t('kpiActive')}
          value={kpis.activeTurns}
          sub={t('kpiActiveSub')}
          tone={kpis.activeTurns > 0 ? 'accent' : 'neutral'}
        />
        <StatCard
          label={t('kpiSpeed')}
          value={speedLabel}
          sub={speedSub}
        />
        <StatCard
          label={t('kpiReviews')}
          value={kpis.reviewCount}
          sub={kpis.reviewCount > 0 ? t('kpiReviewsSub') : t('kpiReviewsOk')}
          tone={kpis.reviewCount > 0 ? 'warn' : 'good'}
          onClick={() => onNavigate('ops')}
        />
      </div>

      {/* Collapsible 3-step onboarding checklist */}
      <section className="dsho-v3-card">
        <SectionHeader
          title={allReady ? t('guideAllReady') : t('guideTitle')}
          subtitle={t('guideSub')}
          actions={
            <Button size="sm" variant="ghost" onClick={() => setGuideOpen((v) => !v)}>
              {guideOpen ? t('guideHide') : t('guideShow')}
            </Button>
          }
        />
        {guideOpen && (
          <div className="dsho-v3-steps">
            <StepItem
              index={1}
              done={step1Done}
              title={t('step1Title')}
              description={step1Done ? t('step1Done', { count: accounts.length }) : t('step1Desc')}
              action={!step1Done && canManage && (
                <Button size="sm" variant="primary" onClick={onAddBot}>
                  {t('step1Action')}
                </Button>
              )}
            />
            <StepItem
              index={2}
              done={step2Done}
              title={t('step2Title')}
              description={step2Done ? t('step2Done') : t('step2Desc')}
              action={
                <Button size="sm" onClick={() => onNavigate('bots')}>
                  {t('step2Action')}
                </Button>
              }
            />
            <StepItem
              index={3}
              done={step3Done}
              title={t('step3Title')}
              description={
                step3Done
                  ? t('step3Done', { version: ecoStatus?.version ? ` (${ecoStatus.version})` : '' })
                  : t('step3Desc')
              }
              action={!step3Done && (
                <Button size="sm" onClick={() => onNavigate('ops')}>
                  {t('step3Action')}
                </Button>
              )}
            />
          </div>
        )}
      </section>

      {/* Quick actions */}
      <section className="dsho-v3-card">
        <SectionHeader title={t('quickActions')} />
        <div className="dsho-v3-row">
          {canManage && (
            <Button variant="primary" onClick={onAddBot}>
              + {t('quickAddBot')}
            </Button>
          )}
          <Button onClick={() => onNavigate('proactive')}>{t('quickPush')}</Button>
          <Button onClick={() => onNavigate('ops')}>{t('quickEco')}</Button>
          <Button onClick={() => onNavigate('ops')}>{t('quickDoctor')}</Button>
        </div>
      </section>

      {/* Recent conversations (virtualized for 5,000+ rows) */}
      <section className="dsho-v3-card">
        <SectionHeader
          title={t('recentTitle')}
          subtitle={t('recentSub')}
          actions={<Pill>{conversations.length}</Pill>}
        />
        <VirtualList
          items={conversations}
          rowHeight={56}
          height={Math.min(392, Math.max(56, conversations.length * 56))}
          ariaLabel={t('recentTitle')}
          getKey={(item) => item.id}
          empty={
            <EmptyState
              title={t('recentEmptyTitle')}
              description={t('recentEmptyDesc')}
            />
          }
          renderItem={(conv) => {
            const dshTitle = getSessionTitle?.(conv.id)
            const displayTitle = dshTitle || conv.name || conv.groupName || conv.address
            return (
              <div className="dsho-v3-conv-row">
                <div className="dsho-v3-conv-info">
                  <span className="dsho-v3-conv-title">
                    {displayTitle}
                  </span>
                  <span className="dsho-v3-conv-meta">
                    <span>{conv.accountLabel}</span>
                    <span>·</span>
                    <span>{channelTypeLabel(t, conv.type)}</span>
                    {dshTitle && conv.name && conv.name !== dshTitle && (
                      <>
                        <span>·</span>
                        <span>{conv.name}</span>
                      </>
                    )}
                    {conv.groupName && (
                      <>
                        <span>·</span>
                        <span>{conv.groupName}</span>
                      </>
                    )}
                    {conv.historical && <Pill>{t('historical')}</Pill>}
                  </span>
                </div>
                <div className="dsho-v3-row">
                  {conv.state && (
                    <Badge tone={convTone(conv.state)}>
                      {t(`conv_${conv.state}` as I18nKey)}
                    </Badge>
                  )}
                  {onOpenSession && (
                    <Button size="sm" onClick={() => onOpenSession(conv.id)}>
                      {t('openSession')}
                    </Button>
                  )}
                </div>
              </div>
            )
          }}
        />
      </section>

      {/* Slash command cheat-sheet */}
      <section className="dsho-v3-card">
        <SectionHeader
          title={t('cmdCheatTitle')}
          subtitle={t('cmdCheatSub')}
          actions={copiedCmd && <Notice tone="good">{t('copied')}: {copiedCmd}</Notice>}
        />
        <div className="dsho-v3-cmd-grid">
          {SLASH_COMMANDS.map((item) => (
            <button
              key={item.cmd}
              type="button"
              className="dsho-v3-cmd-item"
              onClick={() => void handleCopy(item.cmd)}
            >
              <span className="dsho-v3-cmd-code">
                {item.cmd} {copiedCmd === item.cmd ? `· ${t('copied')}` : ''}
              </span>
              <span className="dsho-v3-muted">{t(item.descKey)}</span>
            </button>
          ))}
        </div>
      </section>
    </div>
  )
}
