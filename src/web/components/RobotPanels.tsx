import { useState } from 'react'
import type { AccountSummary } from '../../contracts/index.ts'
import type { Translator } from '../i18n/index.ts'
import { Badge, Button, Field, Notice, OctoMark } from './Primitives.tsx'
import type { AccountSection } from './AccountModal.tsx'

export type SettingPage = AccountSection | 'channels' | 'manage'
const pages = ['identity', 'modelsTitle', 'people', 'behavior', 'channels', 'filesTitle'] as const

export function Directory({
  t,
  account,
  open,
}: {
  t: Translator
  account: AccountSummary
  open: (p: SettingPage) => void
}) {
  return (
    <section className="oc-directory">
      {pages.map((page, index) =>
        account.botKind === 'app' && page === 'channels' ? null : (
          <button key={page} type="button" data-section={page} onClick={() => open(page)}>
            <span className="oc-mark">{String(index + 1).padStart(2, '0')}</span>
            <span>
              <strong>{t(page)}</strong>
              <small>
                {t(page === 'modelsTitle' ? 'modelsHint' : page === 'filesTitle' ? 'filesHint' : `${page}Hint`)}
              </small>
            </span>
            <span aria-hidden="true">›</span>
          </button>
        ),
      )}
    </section>
  )
}

export function BotList({
  t,
  accounts,
  selected,
  choose,
}: {
  t: Translator
  accounts: readonly AccountSummary[]
  selected?: string
  choose: (id: string) => void
}) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const rows = accounts.filter(
    (a) =>
      (filter === 'all' || (filter === 'review' ? a.metrics.reviewCount > 0 : a.status === filter)) &&
      [a.label, a.model, a.cwd, a.botUid].some((value) =>
        value.toLowerCase().includes(query.toLowerCase().trim()),
      ),
  )
  return (
    <div className="oc-roster">
      <div className="dsho-v3-row-between">
        <strong>
          {t('allBots')} · {accounts.length}
        </strong>
        <Badge tone="good">
          {accounts.filter((a) => a.status === 'online').length} {t('status_online')}
        </Badge>
      </div>
      <input
        className="dsho-v3-input"
        type="search"
        aria-label={t('filterBot')}
        placeholder={t('filterBot')}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <select
        className="dsho-v3-select"
        value={filter}
        aria-label={t('activeBot')}
        onChange={(e) => setFilter(e.target.value)}
      >
        <option value="all">{t('allBots')}</option>
        {(
          [
            'online',
            'disabled',
            'starting',
            'reconnecting',
            'waiting_credentials',
            'faulted',
            'stopping',
          ] as const
        ).map((x) => (
          <option key={x} value={x}>
            {t(`status_${x}`)}
          </option>
        ))}
        <option value="review">{t('reviewLabel')}</option>
      </select>
      <div className="oc-items">
        {rows.map((a) => (
          <button type="button" key={a.id} aria-pressed={a.id === selected} onClick={() => choose(a.id)}>
            <span className="oc-mark">
              <OctoMark size={26} />
            </span>
            <span>
              <strong>{a.label}</strong>
              <small>
                {t(`status_${a.status}`)} · {a.botUid}
              </small>
            </span>
            {a.metrics.reviewCount > 0 && <Badge tone="warn">{a.metrics.reviewCount}</Badge>}
          </button>
        ))}
      </div>
      <small>{t('switchHint')}</small>
    </div>
  )
}

export function AccessCheck({ t, account: a }: { t: Translator; account: AccountSummary }) {
  const [uid, user] = useState('')
  const [type, channel] = useState('1')
  const [address, target] = useState('')
  const [mentioned, mention] = useState(true)
  const cfg = a.config
  if (!cfg) return null
  const allowed =
    type === '1' ||
    cfg.channelPolicy === 'joined' ||
    (type === '2' ? cfg.allowedGroupIds : cfg.allowedThreadIds).includes(address.trim())
  const denied =
    !a.enabled ||
    !allowed ||
    (a.senderPolicy === 'allowlist' && !a.allowedUids.includes(uid.trim())) ||
    uid.trim() === a.botUid ||
    (type !== '1' && !mentioned && cfg.mentionPolicy === 'required')
  const tools =
    a.permission === 'text-only' || (a.toolScope === 'private' && type !== '1')
      ? 'onlyText'
      : a.toolScope === 'owner'
        ? 'ownerCheck'
        : 'toolCheck'
  return (
    <details className="dsho-v3-card">
      <summary>{t('accessCheck')}</summary>
      <div className="dsho-v3-stack">
        <small>{t('accessNotice')}</small>
        <Field label={t('actorUid')} htmlFor="oc-actor">
          <input className="dsho-v3-input" id="oc-actor" value={uid} onChange={(e) => user(e.target.value)} />
        </Field>
        <select
          className="dsho-v3-select"
          aria-label={t('channelAll')}
          value={type}
          onChange={(e) => {
            channel(e.target.value)
            target('')
          }}
        >
          <option value="1">{t('channelDm')}</option>
          {a.botKind !== 'app' && (
            <>
              <option value="2">{t('channelGroup')}</option>
              <option value="5">{t('channelTopic')}</option>
            </>
          )}
        </select>
        {type !== '1' && (
          <>
            <input
              className="dsho-v3-input"
              placeholder={type === '2' ? 'Group ID' : 'Group ID____Thread ID'}
              aria-label={t('overridesChannelLabel')}
              value={address}
              onChange={(e) => target(e.target.value)}
            />
            <label>
              <input type="checkbox" checked={mentioned} onChange={(e) => mention(e.target.checked)} /> @{' '}
              {a.label}
            </label>
          </>
        )}
        {uid.trim() && (type === '1' || address.trim()) && (
          <Notice tone={denied ? 'warn' : 'info'}>
            {denied ? t('accessDenied') : t('accessUnknown') + ' · ' + t(tools)}
          </Notice>
        )}
      </div>
    </details>
  )
}

export function Summary({
  account: a,
  t,
  open,
  diagnose,
}: {
  account: AccountSummary
  t: Translator
  open: (key: SettingPage) => void
  diagnose: () => void
}) {
  const m = a.metrics
  const settings: [string, string, SettingPage][] = [
    [t('fieldModel'), a.model || t('defaults'), 'modelsTitle'],
    [
      t('fieldSenderPolicy'),
      a.senderPolicy === 'octo' ? t('senderOcto') : t('senderAllowlist') + ' · ' + a.allowedUids.length,
      'people',
    ],
    [
      t('fieldPermission'),
      a.permission +
        ' · ' +
        t(
          a.toolScope === 'owner'
            ? 'toolScopeOwner'
            : a.toolScope === 'private'
              ? 'toolScopePrivate'
              : 'toolScopeAdmitted',
        ),
      'modelsTitle',
    ],
    [t('fieldSendMode'), t(a.sendMode === 'steer' ? 'sendModeSteer' : 'sendModeQueue'), 'behavior'],
    [t('fieldWorkspace'), a.cwd, 'identity'],
  ]
  if (a.botKind === 'user' && a.config)
    settings.splice(2, 0, [
      t('channelGroup'),
      t(a.config.channelPolicy === 'joined' ? 'rulesJoinedTitle' : 'rulesAllowlistTitle') +
        ' · ' +
        t(a.config.mentionPolicy === 'required' ? 'rulesMentionReqTitle' : 'rulesMentionOctoTitle'),
      'people',
    ])
  return (
    <section className="dsho-v3-card">
      {m.reviewCount > 0 && (
        <Notice
          tone="warn"
          action={
            <Button size="sm" onClick={diagnose}>
              {t('diagnose')}
            </Button>
          }
        >
          {t('reviewLabel')} · {m.reviewCount}
        </Notice>
      )}
      <strong>{t('timeWindow')}</strong>
      <div className="oc-metrics">
        {(['mTurnsTotal', 'mSucceeded', 'mStopped', 'mFailed'] as const).map((key, i) => (
          <div key={key}>
            <small>{t(key)}</small>
            <b>{[m.turnsTotal, m.turnsSucceeded, m.turnsStopped, m.turnsFailed][i]}</b>
          </div>
        ))}
      </div>
      <strong>{t('currentSettings')}</strong>
      <div className="oc-facts">
        {settings.map(([label, value, page]) => (
          <button key={label} type="button" onClick={() => open(page)}>
            <span>{label}</span>
            <strong>{value}</strong>
            <span>›</span>
          </button>
        ))}
      </div>
    </section>
  )
}
