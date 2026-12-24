import { createDoctorView } from './doctor-view.js'
import { createReviewView } from './review-view.js'
import { HEADERS, JSON_HEADERS, Notice, StatCard, makeTr } from './ui-kit.js'

const dict = {
  title: ['运行态势与运维中心', 'Health & operations'],
  telemetry: ['最近 24 小时运行概览', 'Last 24h overview'],
  refresh: ['刷新指标', 'Refresh'],
  turns: ['累计对话回合', 'Total turns'],
  active: ['正在处理', 'Active now'],
  ttft: ['平均 / P95 响应速度', 'Avg / P95 TTFT'],
  waf: ['卡片自动降级', 'Card fallbacks'],
  rate429: ['限流次数', 'Rate limits'],
  reconnects: ['连接重连次数', 'WS reconnects'],
  trunc: ['上下文自动精简', 'Context trims'],
  compactions: ['对话压缩次数', 'Compactions'],
  backupTitle: ['备份与安全升级', 'Backup & safe upgrade'],
  backupHint: ['升级插件前可一键检查是否空闲，并自动创建本地数据库备份。导出的配置已自动隐藏令牌。', 'Check idleness and create a local backup before upgrading. Exported config never contains tokens.'],
  exportBtn: ['导出脱敏配置', 'Export redacted config'],
  upgradeBtn: ['升级前检查 + 备份', 'Check + backup'],
  exported: ['脱敏配置已在下方生成（已尝试复制到剪贴板）。', 'Redacted config generated below.'],
  upgradeIdle: ['所有账号当前空闲，可以安全升级。', 'All accounts idle; safe to upgrade.'],
  upgradeBusy: ['仍有正在进行的任务，建议稍后再升级。', 'Active tasks detected; wait before upgrading.'],
  failed: ['操作未完成，请重试。', 'Request failed.'],
  noAccount: ['请先在「机器人与规则」中添加一个机器人。', 'Add a bot account first.'],
}

export function createOpsView(React, primitives) {
  const { createElement: h, useEffect, useState } = React
  const { Button } = primitives
  const DoctorView = createDoctorView(React, primitives)
  const ReviewView = createReviewView(React, primitives)
  const fmt = v => (v == null ? '—' : `${v}ms`)

  return function OpsView({ account, request, lang = 'zh', disabled = false }) {
    const tr = makeTr(dict, lang)
    const [m, setM] = useState(null)
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState(null)
    const [exportJson, setExportJson] = useState('')
    const id = account?.id

    const load = async () => {
      if (!id) return
      setBusy(true)
      try { setM(await request(`/accounts/${id}/telemetry`, { headers: HEADERS })) }
      catch (err) { setNotice({ error: true, text: `${tr('failed')} (${err?.message || ''})` }) }
      finally { setBusy(false) }
    }
    useEffect(() => { void load() }, [id])

    const doExport = async () => {
      setBusy(true); setNotice(null)
      try {
        const text = JSON.stringify(await request('/config/export', { headers: HEADERS }), null, 2)
        setExportJson(text)
        try { await navigator.clipboard?.writeText(text) } catch {}
        setNotice({ error: false, text: tr('exported') })
      } catch { setNotice({ error: true, text: tr('failed') }) }
      finally { setBusy(false) }
    }

    const doUpgrade = async () => {
      setBusy(true); setNotice(null)
      try {
        const res = await request('/upgrade-check', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ backup: true }) })
        const count = Array.isArray(res?.backups) ? res.backups.filter(b => b?.ok !== false).length : 0
        setNotice({ error: !res?.idle, text: tr(res?.idle ? 'upgradeIdle' : 'upgradeBusy') + (count ? ` (backups: ${count})` : '') })
      } catch { setNotice({ error: true, text: tr('failed') }) }
      finally { setBusy(false) }
    }

    return h('section', { className: 'dsho-panel', 'aria-label': tr('title') },
      !id ? h('div', { className: 'dsho-empty' }, h('p', { className: 'dsho-muted' }, tr('noAccount')))
        : h(React.Fragment, null,
          h('div', { className: 'dsho-card dsho-panel' },
            h('div', { className: 'dsho-head' }, h('h3', null, tr('telemetry')),
              h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: load }, tr('refresh'))),
            h('div', { className: 'dsho-kpi-grid' },
              StatCard(React, { label: tr('turns'), value: String(m?.turnsTotal ?? 0) }),
              StatCard(React, { label: tr('active'), value: String(m?.activeTurns ?? 0) }),
              StatCard(React, { label: tr('ttft'), value: `${fmt(m?.avgTtftMs)} / ${fmt(m?.p95TtftMs)}` }),
              StatCard(React, { label: tr('waf'), value: String(m?.wafBlockedCount ?? 0), tone: (m?.wafBlockedCount ?? 0) > 0 ? 'warn' : 'good' })),
            h('div', { className: 'dsho-counts' },
              ...[
                ['rate429', m?.rateLimited429Count ?? 0],
                ['reconnects', m?.wsReconnects ?? 0],
                ['trunc', m?.contextTruncations ?? 0],
                ['compactions', m?.compactions ?? 0],
              ].map(([k, v]) => h('span', { key: k }, `${tr(k)}: ${v}`)))),
          h(DoctorView, { inline: true, accountId: id, accountLabel: account.label, lang, disabled,
            perform: () => request(`/accounts/${id}/doctor`, { method: 'POST', headers: JSON_HEADERS, body: '{}' }) }),
          h(ReviewView, { inline: true, accountId: id, accountLabel: account.label, lang, disabled,
            load: () => request(`/accounts/${id}/reviews`, { headers: HEADERS }),
            dispose: (seq, action) => request(`/accounts/${id}/reviews/${seq}`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ action }) }) })),
      h('div', { className: 'dsho-card dsho-panel' },
        h('div', null, h('h3', null, tr('backupTitle')), h('p', { className: 'dsho-muted' }, tr('backupHint'))),
        h('div', { className: 'dsho-account-buttons' },
          h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: doExport }, tr('exportBtn')),
          h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: doUpgrade }, tr('upgradeBtn'))),
        Notice(React, notice),
        exportJson && h('textarea', { readOnly: true, rows: 6, value: exportJson, style: { width: '100%', boxSizing: 'border-box', fontFamily: 'ui-monospace,Consolas,monospace', fontSize: 12 } })))
  }
}
