import { useState } from 'react'
import type { AccountSummary } from '../../contracts/index.ts'
import type { ApiClient } from '../store/api-client.ts'
import type { Translator } from '../i18n/index.ts'
import { Button, Notice } from './Primitives.tsx'

type Preference = Pick<AccountSummary, 'sendMode' | 'progressDetail' | 'progressExpansion'>
type Change = { id: string; label: string; revision: string; from: Preference; to: Preference }
const preferences = (a: AccountSummary): Preference => ({
  sendMode: a.sendMode,
  progressDetail: a.progressDetail ?? 'detailed',
  progressExpansion: a.progressExpansion,
})
export function CompareBots({
  accounts,
  api,
  t,
  refresh,
}: {
  accounts: readonly AccountSummary[]
  api: ApiClient
  t: Translator
  refresh: () => Promise<void>
}) {
  const [source, setSource] = useState('')
  const [chosen, setChosen] = useState<string[]>([])
  const [plan, setPlan] = useState<Change[]>([])
  const [undo, setUndo] = useState<Change[]>([])
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState('')
  const current = accounts.find((a) => a.id === source)
  const describe = (a: Preference) =>
    [
      t(a.sendMode === 'queue' ? 'sendModeQueue' : 'sendModeSteer'),
      t(
        a.progressDetail === 'standard'
          ? 'detailStandard'
          : a.progressDetail === 'minimal'
            ? 'detailMinimal'
            : 'detailDetailed',
      ),
      t(
        a.progressExpansion === 'collapsed'
          ? 'expansionCollapsed'
          : a.progressExpansion === 'all'
            ? 'expansionAll'
            : 'expansionList',
      ),
    ].join(' · ')
  const preview = () => {
    if (!current) return
    setPlan(
      accounts
        .filter((a) => a.revision && a.id !== current.id && chosen.includes(a.id))
        .map((a) => ({
          id: a.id,
          label: a.label + ' · ' + a.botUid,
          revision: a.revision!,
          from: preferences(a),
          to: preferences(current),
        })),
    )
    setResult('')
  }
  const save = async () => {
    if (busy || !plan.length) return
    setBusy(true)
    const reverse: Change[] = [],
      failed: string[] = []
    for (const c of plan) {
      try {
        const saved = await api.updateAccount(c.id, { revision: c.revision, account: c.to })
        if (saved.account?.revision && saved.account.id === c.id)
          reverse.push({ ...c, revision: saved.account.revision, from: c.to, to: c.from })
        else failed.push(c.label)
      } catch {
        failed.push(c.label)
      }
    }
    setUndo(reverse)
    setPlan([])
    setChosen([])
    setResult(t('multiDone', { ok: reverse.length, failed: failed.length }) + ' ' + failed.join('、'))
    try {
      await refresh()
    } catch {
      setResult(t('staleNotice'))
    } finally {
      setBusy(false)
    }
  }
  if (accounts.length < 2) return null
  return (
    <details className="dsho-v3-card">
      <summary>{t('multiTitle')}</summary>
      <div className="dsho-v3-stack">
        <Notice tone="info">{t('multiHint')}</Notice>
        <select
          className="dsho-v3-select"
          disabled={busy}
          aria-label={t('multiTemplate')}
          value={source}
          onChange={(e) => {
            setSource(e.target.value)
            setPlan([])
            setChosen([])
          }}
        >
          <option value="">{t('multiTemplate')}</option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label} · {a.botUid}
            </option>
          ))}
        </select>
        {current && <strong>{describe(current)}</strong>}
        {accounts
          .filter((a) => a.id !== source)
          .map((a) => (
            <label key={a.id} className="dsho-v3-checkbox">
              <input
                type="checkbox"
                disabled={busy || !current || !a.revision}
                checked={chosen.includes(a.id)}
                onChange={(e) => {
                  setPlan([])
                  setChosen(e.target.checked ? [...chosen, a.id] : chosen.filter((id) => id !== a.id))
                }}
              />
              <span>
                {a.label} · {a.botUid}
                <small>
                  {a.model || t('defaults')} · {a.permission} · {describe(a)}
                </small>
              </span>
            </label>
          ))}
        {result && <Notice tone="info">{result}</Notice>}
        {plan.length > 0 ? (
          <>
            {plan.map((c) => (
              <div key={c.id}>
                <strong>{c.label}</strong>
                <small>
                  {describe(c.from)} → {describe(c.to)}
                </small>
              </div>
            ))}
            <div className="dsho-v3-row">
              <Button disabled={busy} onClick={() => setPlan([])}>
                {t('cancel')}
              </Button>
              <Button disabled={busy} variant="primary" onClick={save}>
                {busy ? t('saving') : t('confirm')} · {plan.length}
              </Button>
            </div>
          </>
        ) : (
          <div className="dsho-v3-row">
            <Button disabled={busy || !current || !chosen.length} onClick={preview}>
              {t('changePreview')}
            </Button>
            {undo.length > 0 && (
              <Button disabled={busy} onClick={() => setPlan(undo)}>
                {t('multiUndo')}
              </Button>
            )}
          </div>
        )}
      </div>
    </details>
  )
}
