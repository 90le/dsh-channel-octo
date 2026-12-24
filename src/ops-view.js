import { createDoctorView } from './doctor-view.js'
import { createReviewView } from './review-view.js'

const headers = { 'Content-Type': 'application/json', 'x-dsh-octo-client': '1' }

const captions = {
  title: ['运行态势与运维中心', 'Operations & telemetry'],
  telemetry: ['实时运行指标（最近 24h）', 'Live telemetry (last 24h)'],
  refresh: ['刷新指标', 'Refresh'],
  turns: ['总回合', 'Turns'],
  active: ['执行中', 'Active'],
  ttft: ['平均 / P95 首字', 'Avg / P95 TTFT'],
  waf: ['WAF 403 降级', 'WAF 403 fallbacks'],
  rate429: ['429 限流', '429 rate limits'],
  reconnects: ['WS 重连', 'WS reconnects'],
  trunc: ['上下文裁剪', 'Context trims'],
  compactions: ['会话压缩', 'Compactions'],
  backupTitle: ['脱敏配置与安全升级', 'Redacted config & safe upgrade'],
  exportBtn: ['导出脱敏配置 JSON', 'Export redacted config'],
  upgradeBtn: ['升级前空闲检查 + 原子备份', 'Upgrade check + atomic backup'],
  exported: ['脱敏配置已复制（若浏览器允许）并在下方显示。', 'Redacted config exported below (copied if permitted).'],
  upgradeIdle: ['所有账号当前空闲，可安全升级。', 'All accounts are idle; safe to upgrade.'],
  upgradeBusy: ['存在进行中或待发送任务，建议等待完成后再升级。', 'Active or pending tasks detected; wait before upgrading.'],
  failed: ['请求未完成，请稍后重试。', 'Request failed. Please try again.'],
  noAccount: ['请先添加一个 Octo Bot 账号。', 'Add an Octo Bot account first.'],
}

export function createOpsView(React, primitives) {
  const { createElement: h, useEffect, useState } = React
  const { Button } = primitives
  const DoctorView = createDoctorView(React, primitives)
  const ReviewView = createReviewView(React, primitives)
  const talk = lang => key => (captions[key] || [key, key])[lang === 'zh' ? 0 : 1]
  const fmtMs = v => v == null ? '—' : `${v}ms`

  return function OpsView({ account, request, lang = 'zh', disabled = false }) {
    const tr = talk(lang)
    const [metrics, setMetrics] = useState(null)
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState(null)
    const [exportJson, setExportJson] = useState('')
    const accountId = account?.id

    const loadTelemetry = async () => {
      if (!accountId) return
      setBusy(true)
      try {
        const res = await request('/accounts/' + accountId + '/telemetry', { headers: { 'x-dsh-octo-client': '1' } })
        setMetrics(res)
      } catch (err) {
        setNotice({ error: true, text: tr('failed') + (err?.message ? ` (${err.message})` : '') })
      } finally { setBusy(false) }
    }

    useEffect(() => { void loadTelemetry() }, [accountId])

    const doExport = async () => {
      setBusy(true); setNotice(null)
      try {
        const res = await request('/config/export', { headers: { 'x-dsh-octo-client': '1' } })
        const text = JSON.stringify(res, null, 2)
        setExportJson(text)
        try { await navigator.clipboard?.writeText(text) } catch {}
        setNotice({ error: false, text: tr('exported') })
      } catch (err) {
        setNotice({ error: true, text: tr('failed') + (err?.message ? ` (${err.message})` : '') })
      } finally { setBusy(false) }
    }

    const doUpgradeCheck = async () => {
      setBusy(true); setNotice(null)
      try {
        const res = await request('/upgrade-check', {
          method: 'POST', headers, body: JSON.stringify({ backup: true }),
        })
        const msg = res?.idle ? tr('upgradeIdle') : tr('upgradeBusy')
        const backupCount = Array.isArray(res?.backups) ? res.backups.filter(b => b?.ok !== false).length : 0
        setNotice({ error: !res?.idle, text: msg + (backupCount ? ` (backups: ${backupCount})` : '') })
      } catch (err) {
        setNotice({ error: true, text: tr('failed') + (err?.message ? ` (${err.message})` : '') })
      } finally { setBusy(false) }
    }

    return h('section', { className: 'dsho-panel', 'aria-label': tr('title') },
      !accountId
        ? h('p', { className: 'dsho-muted' }, tr('noAccount'))
        : h(React.Fragment, null,
          h('div', { className: 'dsho-card dsho-panel' },
            h('div', { className: 'dsho-head' },
              h('h3', null, tr('telemetry')),
              h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: loadTelemetry }, tr('refresh'))),
            h('div', { className: 'dsho-counts' },
              h('span', null, `${tr('turns')}: ${metrics?.turnsTotal ?? 0}`),
              h('span', null, `${tr('active')}: ${metrics?.activeTurns ?? 0}`),
              h('span', null, `${tr('ttft')}: ${fmtMs(metrics?.avgTtftMs)} / ${fmtMs(metrics?.p95TtftMs)}`),
              h('span', null, `${tr('waf')}: ${metrics?.wafBlockedCount ?? 0}`),
              h('span', null, `${tr('rate429')}: ${metrics?.rateLimited429Count ?? 0}`),
              h('span', null, `${tr('reconnects')}: ${metrics?.wsReconnects ?? 0}`),
              h('span', null, `${tr('trunc')}: ${metrics?.contextTruncations ?? 0}`),
              h('span', null, `${tr('compactions')}: ${metrics?.compactions ?? 0}`))),
          h(DoctorView, {
            inline: true, accountId, accountLabel: account.label, lang, disabled,
            perform: () => request('/accounts/' + accountId + '/doctor', { method: 'POST', headers, body: '{}' }),
          }),
          h(ReviewView, {
            inline: true, accountId, accountLabel: account.label, lang, disabled,
            load: () => request('/accounts/' + accountId + '/reviews', { headers: { 'x-dsh-octo-client': '1' } }),
            dispose: (seq, action) => request('/accounts/' + accountId + '/reviews/' + seq, {
              method: 'POST', headers, body: JSON.stringify({ action }),
            }),
          })),
      h('div', { className: 'dsho-card dsho-panel' },
        h('h3', null, tr('backupTitle')),
        h('div', { className: 'dsho-account-buttons' },
          h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: doExport }, tr('exportBtn')),
          h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: doUpgradeCheck }, tr('upgradeBtn'))),
        notice && h('p', { role: notice.error ? 'alert' : 'status', className: notice.error ? 'dsho-alert' : 'dsho-account-success' }, notice.text),
        exportJson && h('textarea', { readOnly: true, rows: 6, value: exportJson, style: { width: '100%', boxSizing: 'border-box', fontFamily: 'ui-monospace,Consolas,monospace', fontSize: 12 } })))
  }
}
