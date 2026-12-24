import { Field, HEADERS, JSON_HEADERS, Notice, makeTr } from './ui-kit.js'

const dict = {
  title: ['主动推送路由', 'Proactive push routes'],
  hint: ['允许外部系统或定时任务主动给指定频道发消息，自动受限流、静默时段和权限保护。',
    'Allow scheduled jobs or external tools to push messages with rate limits, quiet hours and live permission checks.'],
  refresh: ['刷新', 'Refresh'], fetchGroups: ['拉取 Bot 群聊', 'Fetch bot groups'],
  add: ['保存路由', 'Save route'], remove: ['删除', 'Delete'],
  sendTest: ['发送测试', 'Send test'], empty: ['暂未登记推送路由；在下方选择频道即可添加。', 'No routes registered yet. Add one below.'],
  pickKnown: ['从已有会话快速填入', 'Fill from existing conversation'],
  channelType: ['频道类型', 'Channel type'], channelId: ['频道 ID', 'Channel ID'],
  label: ['备注名称', 'Label'], maxRate: ['每分钟最多发几条', 'Max messages / min'],
  quietStart: ['夜间免打扰开始', 'Quiet hours start'], quietEnd: ['夜间免打扰结束', 'Quiet hours end'],
  testText: ['测试消息内容', 'Test message text'], saved: ['推送路由已保存。', 'Route saved.'],
  deleted: ['路由已删除。', 'Route deleted.'], sent: ['测试推送已发送！', 'Test push sent!'],
  failed: ['操作未完成。', 'Operation failed.'], dm: ['私聊', 'DM'],
  group: ['群聊', 'Group'], topic: ['子区', 'Topic'],
  noAccount: ['请先在「机器人与规则」中添加并启用一个机器人。', 'Add and enable a bot first.'],
}

export function createProactiveView(React, { Button, Input }) {
  const { createElement: h, useEffect, useState } = React
  return function ProactiveView({ accountId, conversations = [], request, lang = 'zh', disabled = false }) {
    const tr = makeTr(dict, lang)
    const [routes, setRoutes] = useState([])
    const [liveChannels, setLiveChannels] = useState([])
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState(null)
    const [form, setForm] = useState({ channelType: '2', channelId: '', label: '', maxRate: '10', quietStart: '', quietEnd: '', testText: '来自 DSH Octo 的主动推送测试消息。' })
    const set = patch => setForm(cur => ({ ...cur, ...patch }))

    const load = async () => {
      if (!accountId) return
      setBusy(true)
      try { const res = await request(`/accounts/${accountId}/proactive-routes`, { headers: HEADERS }); setRoutes(Array.isArray(res.routes) ? res.routes : []) }
      catch (err) { setNotice({ error: true, text: `${tr('failed')} (${err?.message || ''})` }) }
      finally { setBusy(false) }
    }
    useEffect(() => { void load() }, [accountId])
    if (!accountId) return h('div', { className: 'dsho-empty' }, h('p', { className: 'dsho-muted' }, tr('noAccount')))

    const typeLabel = t => Number(t) === 1 ? tr('dm') : Number(t) === 5 ? tr('topic') : tr('group')

    const mutate = async (body, msg) => {
      setBusy(true); setNotice(null)
      try {
        const res = await request(`/accounts/${accountId}/proactive-routes`, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(body) })
        setRoutes(Array.isArray(res.routes) ? res.routes : [])
        setNotice({ error: false, text: tr(msg) })
        return true
      } catch (err) { setNotice({ error: true, text: `${tr('failed')} (${err?.message || ''})` }); return false }
      finally { setBusy(false) }
    }

    const save = async e => {
      e.preventDefault()
      const route = {
        channel_type: Number(form.channelType), channel_id: form.channelId.trim(), label: form.label.trim() || undefined, enabled: true,
        rateLimit: { max: Math.max(1, Math.min(1000, Number(form.maxRate) || 10)), windowMs: 60_000 },
        ...(form.quietStart && form.quietEnd ? { quietHours: { start: form.quietStart, end: form.quietEnd, timezoneOffsetMinutes: 480 } } : {}),
      }
      if (await mutate({ route }, 'saved')) set({ channelId: '', label: '' })
    }

    const sendTest = async route => {
      setBusy(true); setNotice(null)
      try {
        const res = await request(`/accounts/${accountId}/proactive-push`, {
          method: 'POST', headers: JSON_HEADERS,
          body: JSON.stringify({ channel_type: route.channel_type, channel_id: route.channel_id, text: form.testText, idempotencyKey: 'ui-' + Date.now() }),
        })
        setNotice({ error: res?.ok === false, text: res?.ok === false ? `${tr('failed')} (${res.reason || 'blocked'})` : tr('sent') })
      } catch (err) { setNotice({ error: true, text: `${tr('failed')} (${err?.message || ''})` }) }
      finally { setBusy(false) }
    }

    const fetchLiveChannels = async () => {
      if (!accountId) return
      setBusy(true); setNotice(null)
      try {
        const res = await request(`/accounts/${accountId}/channels?refresh=1`, { headers: HEADERS })
        setLiveChannels(Array.isArray(res?.channels) ? res.channels : [])
      } catch (err) { setNotice({ error: true, text: `${tr('failed')} (${err?.message || ''})` }) }
      finally { setBusy(false) }
    }

    const mergedKnown = new Map()
    for (const c of Array.isArray(conversations) ? conversations : []) {
      if ((!c.accountId || c.accountId === accountId) && c.address) {
        mergedKnown.set(`${c.type}:${c.address}`, { type: c.type, address: c.address, name: c.name || c.groupName || '' })
      }
    }
    for (const c of liveChannels) {
      if (c.channelId) {
        mergedKnown.set(`${c.channelType}:${c.channelId}`, { type: c.channelType, address: c.channelId, name: c.name || c.groupName || '' })
      }
    }
    const known = [...mergedKnown.values()]

    return h('section', { className: 'dsho-panel', 'aria-label': tr('title') },
      h('div', { className: 'dsho-card dsho-panel' },
        h('div', { className: 'dsho-head' },
          h('div', null, h('h3', null, tr('title')), h('p', { className: 'dsho-muted' }, tr('hint'))),
          h('div', { className: 'dsho-account-buttons' },
            h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: fetchLiveChannels }, tr('fetchGroups')),
            h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: load }, tr('refresh')))),
        routes.length === 0 ? h('p', { className: 'dsho-muted' }, tr('empty'))
          : h('ul', { className: 'dsho-account-items' }, ...routes.map(r =>
            h('li', { key: r.routeId, className: 'dsho-account-line' },
              h('div', { style: { minWidth: 0 } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                  h('span', { className: 'dsho-pill' }, typeLabel(r.channel_type)),
                  h('strong', null, r.label || r.routeId)),
                h('p', { className: 'dsho-muted' }, [r.channel_id, r.rateLimit ? `${r.rateLimit.max}/min` : null, r.quietHours ? `${r.quietHours.start}-${r.quietHours.end}` : null].filter(Boolean).join(' · '))),
              h('div', { className: 'dsho-account-buttons' },
                h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy || disabled, onClick: () => sendTest(r) }, tr('sendTest')),
                h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy || disabled, onClick: () => mutate({ remove: true, routeId: r.routeId }, 'deleted') }, tr('remove'))))))),
      h('form', { className: 'dsho-card dsho-panel', onSubmit: save },
        known.length > 0 && Field(React, tr('pickKnown'),
          h('select', {
            value: '',
            onChange: e => {
              const hit = known.find(c => `${c.type}:${c.address}` === e.target.value)
              if (hit) set({ channelType: String(hit.type), channelId: hit.address, label: hit.name || '' })
            },
          },
          h('option', { value: '' }, '—'),
          ...known.map(c => h('option', { key: `${c.type}:${c.address}`, value: `${c.type}:${c.address}` },
            `[${typeLabel(c.type)}] ${c.name || c.address}`)))),
        h('div', { className: 'dsho-grid' },
          Field(React, tr('channelType'), h('select', { value: form.channelType, onChange: e => set({ channelType: e.target.value }), disabled: busy || disabled },
            h('option', { value: '1' }, tr('dm')), h('option', { value: '2' }, tr('group')), h('option', { value: '5' }, tr('topic')))),
          Field(React, tr('channelId'), h(Input, { required: true, value: form.channelId, onChange: e => set({ channelId: e.target.value }), disabled: busy || disabled })),
          Field(React, tr('label'), h(Input, { value: form.label, onChange: e => set({ label: e.target.value }), disabled: busy || disabled })),
          Field(React, tr('maxRate'), h(Input, { type: 'number', min: 1, max: 1000, value: form.maxRate, onChange: e => set({ maxRate: e.target.value }), disabled: busy || disabled })),
          Field(React, tr('quietStart'), h(Input, { placeholder: '23:00', value: form.quietStart, onChange: e => set({ quietStart: e.target.value }), disabled: busy || disabled })),
          Field(React, tr('quietEnd'), h(Input, { placeholder: '08:00', value: form.quietEnd, onChange: e => set({ quietEnd: e.target.value }), disabled: busy || disabled }))),
        Field(React, tr('testText'), h(Input, { value: form.testText, onChange: e => set({ testText: e.target.value }), disabled: busy || disabled })),
        h('div', { className: 'dsho-account-buttons' }, h(Button, { type: 'submit', variant: 'primary', size: 'sm', disabled: busy || disabled }, tr('add'))),
        Notice(React, notice)))
  }
}
