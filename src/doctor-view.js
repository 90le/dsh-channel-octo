const captions = {
  open: ['诊断体检', 'Doctor check'],
  title: ['账号健康体检（只读）', 'Account health check (read-only)'],
  hint: ['仅执行只读检查，不会向任何频道发送测试消息，也不返回令牌或密钥。', 'Runs read-only checks only. Never sends test messages or returns tokens or secrets.'],
  run: ['重新体检', 'Re-run doctor'],
  close: ['关闭', 'Close'],
  loading: ['正在体检…', 'Running diagnostics…'],
  idle: ['点击「重新体检」开始只读健康检查。', 'Click "Re-run doctor" to start a read-only health check.'],
  failed: ['体检未完成，请稍后重试。', 'Diagnostic check failed. Please try again.'],
  readOnly: ['只读', 'Read-only'],
  checkedAt: ['检查时间', 'Checked at'],
  green: ['正常', 'Healthy'],
  yellow: ['警告', 'Warning'],
  red: ['异常', 'Error'],
  summary: ['摘要', 'Summary'],
  remediation: ['建议', 'Hint'],
}

const styles = `
dialog.dsho-doctor-modal[open] {
  display:flex!important; flex-direction:column; position:fixed; inset:0; margin:auto!important;
  box-sizing:border-box; width:min(760px,calc(100vw - 32px))!important;
  height:min(720px,calc(100dvh - 48px)); max-height:calc(100dvh - 48px);
  min-width:0; min-height:0; padding:0!important; overflow:hidden;
  border:1px solid var(--dsho-edge,#d9dce3); border-radius:16px;
  background:var(--dsw-alias-bg-layer-1,var(--dsho-soft,Canvas)); color:inherit;
  box-shadow:0 20px 72px #0003; font:inherit;
}
.dsho-doctor-modal::backdrop { background:#0006; }
.dsho-doctor-head { display:flex; align-items:center; justify-content:space-between; gap:12px; flex:none; padding:16px 22px; border-bottom:1px solid var(--dsho-edge,#d9dce3); }
.dsho-doctor-head h2 { margin:0; font-size:17px; line-height:24px; }
.dsho-doctor-body { flex:1; display:grid; align-content:start; gap:14px; min-height:0; overflow:auto; padding:18px 22px 24px; overscroll-behavior:contain; }
.dsho-doctor-toolbar { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px; }
.dsho-doctor-summary { display:flex; align-items:center; flex-wrap:wrap; gap:8px; font-size:12px; }
.dsho-doctor-grid { display:grid; gap:10px; list-style:none; padding:0; margin:0; }
.dsho-doctor-card { display:grid; gap:6px; padding:12px 14px; border:1px solid var(--dsho-edge,#d9dce3); border-radius:10px; border-inline-start-width:4px; }
.dsho-doctor-card[data-status="green"] { border-inline-start-color:var(--dsw-alias-text-success,#27764f); }
.dsho-doctor-card[data-status="yellow"] { border-inline-start-color:var(--dsw-alias-text-warning,#a05a15); }
.dsho-doctor-card[data-status="red"] { border-inline-start-color:var(--dsw-alias-text-error,#b13c39); }
.dsho-doctor-card-top { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.dsho-doctor-card-top strong { font-size:13px; }
.dsho-doctor-detail { margin:0; font-size:12px; line-height:1.55; overflow-wrap:anywhere; }
.dsho-doctor-hint { margin:0; font-size:12px; line-height:1.55; color:var(--dsho-muted,#626977); overflow-wrap:anywhere; }
`

const toneClass = status => status === 'green' ? 'dsho-good' : status === 'red' ? 'dsho-fault' : 'dsho-busy'

export function createDoctorView(React, { Button }) {
  const { createElement: h, useEffect, useRef, useState } = React
  const talk = lang => key => (captions[key] || [key, key])[lang === 'zh' ? 0 : 1]

  function Report({ report, lang, tr }) {
    const checks = Array.isArray(report?.checks) ? report.checks : []
    const summary = report?.summary ?? {
      green: checks.filter(c => c.status === 'green').length,
      yellow: checks.filter(c => c.status === 'yellow').length,
      red: checks.filter(c => c.status === 'red').length,
      total: checks.length,
    }
    const overall = ['green', 'yellow', 'red'].includes(report?.status) ? report.status : 'yellow'
    return h(React.Fragment, null,
      h('div', { className: 'dsho-doctor-summary' },
        h('span', { className: 'dsho-badge ' + toneClass(overall) }, tr(overall)),
        h('span', { className: 'dsho-badge' }, tr('readOnly')),
        h('span', { className: 'dsho-muted' },
          `${tr('summary')}: ${tr('green')} ${summary.green ?? 0} · ${tr('yellow')} ${summary.yellow ?? 0} · ${tr('red')} ${summary.red ?? 0}`),
        report?.checkedAt && h('span', { className: 'dsho-muted' },
          `${tr('checkedAt')}: ${report.checkedAt}`)),
      h('ul', { className: 'dsho-doctor-grid', 'aria-label': tr('title') },
        ...checks.map(item => {
          const st = ['green', 'yellow', 'red'].includes(item.status) ? item.status : 'yellow'
          return h('li', { key: item.id || item.title, className: 'dsho-doctor-card', 'data-status': st },
            h('div', { className: 'dsho-doctor-card-top' },
              h('strong', null, item.title || item.id),
              h('span', { className: 'dsho-badge ' + toneClass(st) }, tr(st))),
            item.detail && h('p', { className: 'dsho-doctor-detail' }, item.detail),
            item.hint && h('p', { className: 'dsho-doctor-hint' }, `${tr('remediation')}: ${item.hint}`))
        })))
  }

  function Panel({ accountLabel, lang, disabled, busy, perform, close }) {
    const tr = talk(lang)
    const dialog = useRef(null)
    const alive = useRef(true)
    const [working, setWorking] = useState(false)
    const [report, setReport] = useState(null)
    const [error, setError] = useState('')
    const run = async () => {
      if (disabled || busy || working) return
      setWorking(true)
      setError('')
      try {
        const result = await perform()
        if (alive.current) setReport(result)
      } catch (err) {
        if (alive.current) setError(tr('failed') + (err?.message ? ` (${err.message})` : ''))
      } finally {
        if (alive.current) setWorking(false)
      }
    }
    useEffect(() => {
      alive.current = true
      const el = dialog.current
      if (el && !el.open) el.showModal()
      void run()
      return () => {
        alive.current = false
        if (el?.open) el.close()
      }
    }, [])
    return h('dialog', {
      ref: dialog,
      className: 'dsho-modal dsho-doctor-modal',
      'aria-label': tr('title'),
      onClose: close,
      onCancel: event => { event.stopPropagation() },
    },
    h('style', null, styles),
    h('header', { className: 'dsho-doctor-head' },
      h('div', null,
        h('h2', null, tr('title')),
        accountLabel && h('p', { className: 'dsho-account-note' }, accountLabel)),
      h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: () => dialog.current?.close(), 'aria-label': tr('close') }, '×')),
    h('section', { className: 'dsho-doctor-body' },
      h('p', { className: 'dsho-account-note' }, tr('hint')),
      h('div', { className: 'dsho-doctor-toolbar' },
        h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !!(disabled || busy || working), onClick: run }, tr('run'))),
      working && h('p', { role: 'status', className: 'dsho-account-note' }, tr('loading')),
      error && h('p', { role: 'alert', className: 'dsho-alert' }, error),
      report ? h(Report, { report, lang, tr }) : !working && !error && h('p', { className: 'dsho-account-note' }, tr('idle'))))
  }

  function InlinePanel({ accountLabel, lang, disabled, busy, perform }) {
    const tr = talk(lang)
    const alive = useRef(true)
    const [working, setWorking] = useState(false)
    const [report, setReport] = useState(null)
    const [error, setError] = useState('')
    const run = async () => {
      if (disabled || busy || working) return
      setWorking(true)
      setError('')
      try {
        const result = await perform()
        if (alive.current) setReport(result)
      } catch (err) {
        if (alive.current) setError(tr('failed') + (err?.message ? ` (${err.message})` : ''))
      } finally {
        if (alive.current) setWorking(false)
      }
    }
    useEffect(() => {
      alive.current = true
      void run()
      return () => { alive.current = false }
    }, [accountLabel])
    return h('section', { className: 'dsho-card dsho-panel', 'aria-label': tr('title') },
      h('style', null, styles),
      h('div', { className: 'dsho-head' },
        h('div', null, h('h3', null, tr('title')), h('p', { className: 'dsho-muted' }, tr('hint'))),
        h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !!(disabled || busy || working), onClick: run }, tr('run'))),
      working && h('p', { role: 'status', className: 'dsho-muted' }, tr('loading')),
      error && h('p', { role: 'alert', className: 'dsho-alert' }, error),
      report ? h(Report, { report, lang, tr }) : !working && !error && h('p', { className: 'dsho-muted' }, tr('idle')))
  }

  return function DoctorView({ accountId, accountLabel, lang = 'zh', disabled = false, busy = false, perform, inline = false }) {
    const tr = talk(lang)
    const [open, setOpen] = useState(false)
    if (inline) return h(InlinePanel, { key: accountId || 'default', accountLabel, lang, disabled, busy, perform })
    return h('section', { className: 'dsho-account-footer', 'aria-label': tr('open') },
      h('div', { className: 'dsho-account-buttons' },
        h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !!(disabled || busy), onClick: () => setOpen(true) }, tr('open'))),
      open && h(Panel, { key: accountId || 'default', accountLabel, lang, disabled, busy, perform, close: () => setOpen(false) }))
  }
}
