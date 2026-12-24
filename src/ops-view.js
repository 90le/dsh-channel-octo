import { createDoctorView } from './doctor-view.js'
import { createReviewView } from './review-view.js'
import { HEADERS, JSON_HEADERS, Notice, makeTr } from './ui-kit.js'

const dict = {
  title: ['运行态势与运维中心', 'Operations & telemetry'],
  telemetry: ['实时运行指标（最近 24h）', 'Live telemetry (last 24h)'],
  refresh: ['刷新指标', 'Refresh'], turns: ['总回合', 'Turns'], active: ['执行中', 'Active'],
  ttft: ['平均 / P95 首字', 'Avg / P95 TTFT'], waf: ['WAF 降级', 'WAF fallbacks'],
  rate429: ['429 限流', '429 limits'], reconnects: ['WS 重连', 'WS reconnects'],
  trunc: ['上下文裁剪', 'Trims'], compactions: ['会话压缩', 'Compactions'],
  backupTitle: ['备份与安全升级', 'Backup & safe upgrade'],
  exportBtn: ['导出脱敏配置 JSON', 'Export redacted config'],
  upgradeBtn: ['升级前检查 + 原子备份', 'Upgrade check + backup'],
  exported: ['脱敏配置已在下方生成（已尝试复制）。', 'Redacted config generated below.'],
  upgradeIdle: ['所有账号当前空闲，可安全升级。', 'All accounts idle; safe to upgrade.'],
  upgradeBusy: ['仍有进行中或待发送任务，请稍后再升级。', 'Active tasks detected; wait before upgrading.'],
  failed: ['操作未完成，请重试。', 'Request failed.'],
  noAccount: ['请先添加一个 Bot 账号。', 'Add a bot account first.'],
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
      !id ? h('p', { className: 'dsho-muted' }, tr('noAccount'))
        : h(React.Fragment, null,
          h('div', { className: 'dsho-card dsho-panel' },
            h('div', { className: 'dsho-head' }, h('h3', null, tr('telemetry')),
              h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: load }, tr('refresh'))),
            h('div', { className: 'dsho-counts' },
              ...[
                ['turns', m?.turnsTotal ?? 0], ['active', m?.activeTurns ?? 0],
                ['ttft', `${fmt(m?.avgTtftMs)} / ${fmt(m?.p95TtftMs)}`], ['waf', m?.wafBlockedCount ?? 0],
                ['rate429', m?.rateLimited429Count ?? 0], ['reconnects', m?.wsReconnects ?? 0],
                ['trunc', m?.contextTruncations ?? 0], ['compactions', m?.compactions ?? 0],
              ].map(([k, v]) => h('span', { key: k }, `${tr(k)}: ${v}`)))),
          h(DoctorView, { inline: true, accountId: id, accountLabel: account.label, lang, disabled,
            perform: () => request(`/accounts/${id}/doctor`, { method: 'POST', headers: JSON_HEADERS, body: '{}' }) }),
          h(ReviewView, { inline: true, accountId: id, accountLabel: account.label, lang, disabled,
            load: () => request(`/accounts/${id}/reviews`, { headers: HEADERS }),
            dispose: (seq, action) => request(`/accounts/${id}/reviews/${seq}`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ action }) }) })),
      h('div', { className: 'dsho-card dsho-panel' },
        h('h3', null, tr('backupTitle')),
        h('div', { className: 'dsho-account-buttons' },
          h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: doExport }, tr('exportBtn')),
          h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: doUpgrade }, tr('upgradeBtn'))),
        Notice(React, notice),
        exportJson && h('textarea', { readOnly: true, rows: 6, value: exportJson, style: { width: '100%', boxSizing: 'border-box', fontFamily: 'ui-monospace,Consolas,monospace', fontSize: 12 } })))
  }
}
