const captions = {
  open: ['待核对队列', 'Review queue'],
  title: ['待核对消息队列（已脱敏）', 'Review queue (sanitized)'],
  hint: ['已自动脱敏令牌与密钥。仅明确未执行的任务允许「重新入队」；可能已发送或状态不明的消息禁止重放。', 'Tokens and secrets are automatically redacted. Only explicitly unexecuted jobs can be requeued; ambiguous or sent messages cannot be replayed.'],
  refresh: ['刷新队列', 'Refresh queue'],
  close: ['关闭', 'Close'],
  loading: ['正在读取队列…', 'Loading queue…'],
  empty: ['当前没有待核对项。', 'No items waiting for review.'],
  failed: ['操作未完成，请刷新后重试。', 'Operation failed. Refresh and try again.'],
  seq: ['序号', 'Seq'],
  channel: ['频道', 'Channel'],
  issue: ['问题', 'Issue'],
  attempts: ['尝试次数', 'Attempts'],
  time: ['接收时间', 'Received'],
  archive: ['标记已核对/归档', 'Mark reviewed / archive'],
  requeue: ['重新入队', 'Requeue'],
  requeueBlocked: ['不可重放', 'Replay blocked'],
  confirmArchive: ['确认将此项标记为已核对并归档？', 'Mark this item as reviewed and archive it?'],
  confirmRequeue: ['确认将此未执行任务重新入队？', 'Requeue this explicitly unexecuted job?'],
  confirm: ['确认', 'Confirm'],
  cancel: ['取消', 'Cancel'],
  archivedDone: ['已归档。', 'Archived.'],
  requeuedDone: ['已重新入队。', 'Requeued.'],
  reason_already_sent: ['已有发送结果，禁止重复发送。', 'Already has a delivery result; replay refused.'],
  reason_already_attempted: ['已尝试执行过，状态可能不明，禁止重放。', 'Already attempted; outcome may be ambiguous, replay refused.'],
  reason_ambiguous_or_executed_issue: ['问题类型可能已触发副作用，禁止自动重放。', 'Issue type may have caused side effects; replay refused.'],
  reason_missing_input: ['缺少原始输入，无法重新入队。', 'Missing original input; cannot requeue.'],
  reason_explicitly_unexecuted: ['明确未执行，可安全重新入队。', 'Explicitly unexecuted; safe to requeue.'],
  reason_fallback: ['不满足重新入队安全条件。', 'Does not meet safe requeue criteria.'],
}

const styles = `
dialog.dsho-review-modal[open] {
  display:flex!important; flex-direction:column; position:fixed; inset:0; margin:auto!important;
  box-sizing:border-box; width:min(820px,calc(100vw - 32px))!important;
  height:min(760px,calc(100dvh - 48px)); max-height:calc(100dvh - 48px);
  min-width:0; min-height:0; padding:0!important; overflow:hidden;
  border:1px solid var(--dsho-edge,#d9dce3); border-radius:16px;
  background:var(--dsw-alias-bg-layer-1,var(--dsho-soft,Canvas)); color:inherit;
  box-shadow:0 20px 72px #0003; font:inherit;
}
.dsho-review-modal::backdrop { background:#0006; }
.dsho-review-head { display:flex; align-items:center; justify-content:space-between; gap:12px; flex:none; padding:16px 22px; border-bottom:1px solid var(--dsho-edge,#d9dce3); }
.dsho-review-head h2 { margin:0; font-size:17px; line-height:24px; }
.dsho-review-body { flex:1; display:grid; align-content:start; gap:14px; min-height:0; overflow:auto; padding:18px 22px 24px; overscroll-behavior:contain; }
.dsho-review-list { list-style:none; padding:0; margin:0; display:grid; gap:10px; }
.dsho-review-card { display:grid; gap:8px; padding:14px; border:1px solid var(--dsho-edge,#d9dce3); border-radius:10px; }
.dsho-review-meta { display:flex; flex-wrap:wrap; gap:6px 12px; font-size:12px; color:var(--dsho-muted,#626977); }
.dsho-review-preview { margin:0; padding:8px 10px; border-radius:6px; background:var(--dsho-row,#f3f5f8); font-size:12px; white-space:pre-wrap; overflow-wrap:anywhere; }
.dsho-review-reason { margin:0; font-size:12px; color:var(--dsho-muted,#626977); }
`

function formatTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  try { return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + 'Z' } catch { return '—' }
}

export function createReviewView(React, { Button }) {
  const { createElement: h, useEffect, useRef, useState } = React
  const talk = lang => key => (captions[key] || [key, key])[lang === 'zh' ? 0 : 1]
  const reasonText = (reason, tr) => {
    const key = 'reason_' + (reason || '')
    return captions[key] ? tr(key) : tr('reason_fallback')
  }

  function Panel({ accountLabel, lang, disabled, busy, load, dispose, close }) {
    const tr = talk(lang)
    const dialog = useRef(null)
    const alive = useRef(true)
    const [items, setItems] = useState(null)
    const [working, setWorking] = useState(false)
    const [notice, setNotice] = useState(null)
    const [pendingAction, setPendingAction] = useState(null)

    const refresh = async () => {
      if (disabled || busy || working) return
      setWorking(true)
      setNotice(null)
      try {
        const result = await load()
        const list = Array.isArray(result) ? result : (Array.isArray(result?.reviews) ? result.reviews : [])
        if (alive.current) setItems(list)
      } catch (err) {
        if (alive.current) setNotice({ error: true, text: tr('failed') + (err?.message ? ` (${err.message})` : '') })
      } finally {
        if (alive.current) setWorking(false)
      }
    }

    const execute = async () => {
      if (!pendingAction || disabled || busy || working) return
      const { seq, action } = pendingAction
      setWorking(true)
      setNotice(null)
      try {
        const result = await dispose(seq, action)
        if (!alive.current) return
        if (result?.ok === false) {
          setNotice({ error: true, text: reasonText(result.reason, tr) })
        } else {
          setItems(prev => (prev || []).filter(item => item.seq !== seq))
          setNotice({ error: false, text: tr(action === 'requeue' ? 'requeuedDone' : 'archivedDone') })
        }
      } catch (err) {
        if (alive.current) setNotice({ error: true, text: tr('failed') + (err?.message ? ` (${err.message})` : '') })
      } finally {
        if (alive.current) { setPendingAction(null); setWorking(false) }
      }
    }

    useEffect(() => {
      alive.current = true
      const el = dialog.current
      if (el && !el.open) el.showModal()
      void refresh()
      return () => { alive.current = false; if (el?.open) el.close() }
    }, [])

    const blocked = !!(disabled || busy || working)
    return h('dialog', {
      ref: dialog,
      className: 'dsho-modal dsho-review-modal',
      'aria-label': tr('title'),
      onClose: close,
      onCancel: event => { event.stopPropagation() },
    },
    h('style', null, styles),
    h('header', { className: 'dsho-review-head' },
      h('div', null,
        h('h2', null, tr('title')),
        accountLabel && h('p', { className: 'dsho-account-note' }, accountLabel)),
      h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: () => dialog.current?.close(), 'aria-label': tr('close') }, '×')),
    h('section', { className: 'dsho-review-body' },
      h('p', { className: 'dsho-account-note' }, tr('hint')),
      h('div', { className: 'dsho-account-buttons' },
        h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: blocked, onClick: refresh }, tr('refresh'))),
      working && h('p', { role: 'status', className: 'dsho-account-note' }, tr('loading')),
      notice && h('p', { role: notice.error ? 'alert' : 'status', className: notice.error ? 'dsho-alert' : 'dsho-account-success' }, notice.text),
      items && items.length === 0 && !working && h('p', { className: 'dsho-account-note' }, tr('empty')),
      items && items.length > 0 && h('ul', { className: 'dsho-review-list', 'aria-label': tr('title') },
        ...items.map(item => {
          const eligible = item.requeue_eligible === true
          const confirmingThis = pendingAction?.seq === item.seq
          return h('li', { key: item.seq, className: 'dsho-review-card' },
            h('div', { className: 'dsho-review-meta' },
              h('strong', null, `${tr('seq')} #${item.seq}`),
              h('span', { className: 'dsho-badge dsho-fault' }, `${tr('issue')}: ${item.issue || 'review'}`),
              h('span', null, `${tr('channel')}: ${item.channel_id || '—'}`),
              h('span', null, `${tr('attempts')}: ${item.attempts ?? 0}`),
              h('span', null, `${tr('time')}: ${formatTime(item.received_ms)}`)),
            item.preview && h('p', { className: 'dsho-review-preview' }, item.preview),
            h('p', { className: 'dsho-review-reason' },
              (eligible ? '' : `${tr('requeueBlocked')} · `) + reasonText(item.disposition_reason, tr)),
            confirmingThis
              ? h('div', { className: 'dsho-account-buttons' },
                h('span', { className: 'dsho-account-note' }, tr(pendingAction.action === 'requeue' ? 'confirmRequeue' : 'confirmArchive')),
                h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: blocked, onClick: execute }, tr('confirm')),
                h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: blocked, onClick: () => setPendingAction(null) }, tr('cancel')))
              : h('div', { className: 'dsho-account-buttons' },
                h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: blocked,
                  onClick: () => setPendingAction({ seq: item.seq, action: 'archive' }) }, tr('archive')),
                h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: blocked || !eligible,
                  title: eligible ? undefined : reasonText(item.disposition_reason, tr),
                  onClick: () => { if (eligible) setPendingAction({ seq: item.seq, action: 'requeue' }) } }, tr('requeue'))))
        }))))
  }

  function InlinePanel({ accountLabel, lang, disabled, busy, load, dispose }) {
    const tr = talk(lang)
    const alive = useRef(true)
    const [items, setItems] = useState(null)
    const [working, setWorking] = useState(false)
    const [notice, setNotice] = useState(null)
    const [pendingAction, setPendingAction] = useState(null)
    const refresh = async () => {
      if (disabled || busy || working) return
      setWorking(true)
      setNotice(null)
      try {
        const result = await load()
        const list = Array.isArray(result) ? result : (Array.isArray(result?.reviews) ? result.reviews : [])
        if (alive.current) setItems(list)
      } catch (err) {
        if (alive.current) setNotice({ error: true, text: tr('failed') + (err?.message ? ` (${err.message})` : '') })
      } finally {
        if (alive.current) setWorking(false)
      }
    }
    const execute = async () => {
      if (!pendingAction || disabled || busy || working) return
      const { seq, action } = pendingAction
      setWorking(true)
      setNotice(null)
      try {
        const result = await dispose(seq, action)
        if (!alive.current) return
        if (result?.ok === false) setNotice({ error: true, text: reasonText(result.reason, tr) })
        else {
          setItems(prev => (prev || []).filter(item => item.seq !== seq))
          setNotice({ error: false, text: tr(action === 'requeue' ? 'requeuedDone' : 'archivedDone') })
        }
      } catch (err) {
        if (alive.current) setNotice({ error: true, text: tr('failed') + (err?.message ? ` (${err.message})` : '') })
      } finally {
        if (alive.current) { setPendingAction(null); setWorking(false) }
      }
    }
    useEffect(() => {
      alive.current = true
      void refresh()
      return () => { alive.current = false }
    }, [accountLabel])
    const blocked = !!(disabled || busy || working)
    return h('section', { className: 'dsho-card dsho-panel', 'aria-label': tr('title') },
      h('style', null, styles),
      h('div', { className: 'dsho-head' },
        h('div', null, h('h3', null, tr('title')), h('p', { className: 'dsho-muted' }, tr('hint'))),
        h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: blocked, onClick: refresh }, tr('refresh'))),
      working && h('p', { role: 'status', className: 'dsho-muted' }, tr('loading')),
      notice && h('p', { role: notice.error ? 'alert' : 'status', className: notice.error ? 'dsho-alert' : 'dsho-account-success' }, notice.text),
      items && items.length === 0 && !working && h('p', { className: 'dsho-muted' }, tr('empty')),
      items && items.length > 0 && h('ul', { className: 'dsho-review-list', 'aria-label': tr('title') },
        ...items.map(item => {
          const eligible = item.requeue_eligible === true
          const confirmingThis = pendingAction?.seq === item.seq
          return h('li', { key: item.seq, className: 'dsho-review-card' },
            h('div', { className: 'dsho-review-meta' },
              h('strong', null, `${tr('seq')} #${item.seq}`),
              h('span', { className: 'dsho-badge dsho-fault' }, `${tr('issue')}: ${item.issue || 'review'}`),
              h('span', null, `${tr('channel')}: ${item.channel_id || '—'}`),
              h('span', null, `${tr('attempts')}: ${item.attempts ?? 0}`),
              h('span', null, `${tr('time')}: ${formatTime(item.received_ms)}`)),
            item.preview && h('p', { className: 'dsho-review-preview' }, item.preview),
            h('p', { className: 'dsho-review-reason' },
              (eligible ? '' : `${tr('requeueBlocked')} · `) + reasonText(item.disposition_reason, tr)),
            confirmingThis
              ? h('div', { className: 'dsho-account-buttons' },
                h('span', { className: 'dsho-muted' }, tr(pendingAction.action === 'requeue' ? 'confirmRequeue' : 'confirmArchive')),
                h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: blocked, onClick: execute }, tr('confirm')),
                h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: blocked, onClick: () => setPendingAction(null) }, tr('cancel')))
              : h('div', { className: 'dsho-account-buttons' },
                h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: blocked,
                  onClick: () => setPendingAction({ seq: item.seq, action: 'archive' }) }, tr('archive')),
                h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: blocked || !eligible,
                  onClick: () => { if (eligible) setPendingAction({ seq: item.seq, action: 'requeue' }) } }, tr('requeue'))))
        })))
  }

  return function ReviewView({ accountId, accountLabel, lang = 'zh', disabled = false, busy = false, load, dispose, inline = false }) {
    const tr = talk(lang)
    const [open, setOpen] = useState(false)
    if (inline) return h(InlinePanel, { key: accountId || 'default', accountLabel, lang, disabled, busy, load, dispose })
    return h('section', { className: 'dsho-account-footer', 'aria-label': tr('open') },
      h('div', { className: 'dsho-account-buttons' },
        h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !!(disabled || busy), onClick: () => setOpen(true) }, tr('open'))),
      open && h(Panel, { key: accountId || 'default', accountLabel, lang, disabled, busy, load, dispose, close: () => setOpen(false) }))
  }
}
