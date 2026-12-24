const headers = { 'Content-Type': 'application/json', 'x-dsh-octo-client': '1' }

const captions = {
  title: ['主动推送路由', 'Proactive push routes'],
  hint: ['显式登记允许外部系统/定时任务主动推送的 Octo 频道，受频率限制、静默时段、幂等去重与实时权限检查保护。',
    'Register Octo channels allowed to receive proactive pushes with rate limits, quiet hours, idempotency dedup and live permission checks.'],
  refresh: ['刷新', 'Refresh'],
  add: ['保存路由', 'Save route'],
  remove: ['删除', 'Delete'],
  toggleOn: ['启用', 'Enable'],
  toggleOff: ['停用', 'Disable'],
  channelType: ['频道类型', 'Channel type'],
  channelId: ['频道 ID', 'Channel ID'],
  label: ['备注名称', 'Label'],
  maxRate: ['每分钟上限', 'Max / min'],
  quietStart: ['静默开始 (HH:MM)', 'Quiet start'],
  quietEnd: ['静默结束 (HH:MM)', 'Quiet end'],
  empty: ['暂未登记主动推送路由。', 'No proactive routes registered yet.'],
  testTitle: ['发送测试推送', 'Send test push'],
  testText: ['测试内容', 'Message text'],
  sendTest: ['发送测试', 'Send test'],
  saved: ['路由已保存。', 'Route saved.'],
  deleted: ['路由已删除。', 'Route deleted.'],
  sent: ['测试推送已发送。', 'Test push sent.'],
  failed: ['操作未完成。', 'Operation failed.'],
  dm: ['私聊 (1)', 'DM (1)'],
  group: ['群聊 (2)', 'Group (2)'],
  topic: ['子区 (5)', 'Topic (5)'],
  noAccount: ['请先添加并启用一个 Octo Bot。', 'Add and enable an Octo Bot first.'],
}

export function createProactiveView(React, { Button, Input }) {
  const { createElement: h, useEffect, useState } = React
  const talk = lang => key => (captions[key] || [key, key])[lang === 'zh' ? 0 : 1]

  return function ProactiveView({ accountId, request, lang = 'zh', disabled = false }) {
    const tr = talk(lang)
    const [routes, setRoutes] = useState([])
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState(null)
    const [channelType, setChannelType] = useState('2')
    const [channelId, setChannelId] = useState('')
    const [label, setLabel] = useState('')
    const [maxRate, setMaxRate] = useState('10')
    const [quietStart, setQuietStart] = useState('')
    const [quietEnd, setQuietEnd] = useState('')
    const [testText, setTestText] = useState('来自 DSH Octo 的主动推送测试消息。')

    const load = async () => {
      if (!accountId) return
      setBusy(true)
      try {
        const res = await request('/accounts/' + accountId + '/proactive-routes', { headers: { 'x-dsh-octo-client': '1' } })
        setRoutes(Array.isArray(res.routes) ? res.routes : [])
      } catch (err) {
        setNotice({ error: true, text: tr('failed') + (err?.message ? ` (${err.message})` : '') })
      } finally { setBusy(false) }
    }

    useEffect(() => { void load() }, [accountId])

    if (!accountId) return h('p', { className: 'dsho-muted' }, tr('noAccount'))

    const saveRoute = async event => {
      event.preventDefault()
      const route = {
        channel_type: Number(channelType),
        channel_id: channelId.trim(),
        label: label.trim() || undefined,
        enabled: true,
        rateLimit: { max: Math.max(1, Math.min(1000, Number(maxRate) || 10)), windowMs: 60_000 },
        ...(quietStart && quietEnd ? { quietHours: { start: quietStart, end: quietEnd, timezoneOffsetMinutes: 480 } } : {}),
      }
      setBusy(true); setNotice(null)
      try {
        const res = await request('/accounts/' + accountId + '/proactive-routes', {
          method: 'PUT', headers, body: JSON.stringify({ route }),
        })
        setRoutes(Array.isArray(res.routes) ? res.routes : [])
        setChannelId(''); setLabel('')
        setNotice({ error: false, text: tr('saved') })
      } catch (err) {
        setNotice({ error: true, text: tr('failed') + (err?.message ? ` (${err.message})` : '') })
      } finally { setBusy(false) }
    }

    const removeRoute = async routeId => {
      setBusy(true); setNotice(null)
      try {
        const res = await request('/accounts/' + accountId + '/proactive-routes', {
          method: 'PUT', headers, body: JSON.stringify({ remove: true, routeId }),
        })
        setRoutes(Array.isArray(res.routes) ? res.routes : [])
        setNotice({ error: false, text: tr('deleted') })
      } catch (err) {
        setNotice({ error: true, text: tr('failed') + (err?.message ? ` (${err.message})` : '') })
      } finally { setBusy(false) }
    }

    const sendTest = async route => {
      setBusy(true); setNotice(null)
      try {
        const res = await request('/accounts/' + accountId + '/proactive-push', {
          method: 'POST', headers,
          body: JSON.stringify({
            channel_type: route.channel_type,
            channel_id: route.channel_id,
            text: testText,
            idempotencyKey: 'ui-test-' + Date.now(),
          }),
        })
        setNotice({ error: res?.ok === false, text: res?.ok === false ? (tr('failed') + ` (${res.reason || 'blocked'})`) : tr('sent') })
      } catch (err) {
        setNotice({ error: true, text: tr('failed') + (err?.message ? ` (${err.message})` : '') })
      } finally { setBusy(false) }
    }

    return h('section', { className: 'dsho-panel', 'aria-label': tr('title') },
      h('div', { className: 'dsho-card dsho-panel' },
        h('div', { className: 'dsho-head' },
          h('div', null, h('h3', null, tr('title')), h('p', { className: 'dsho-muted' }, tr('hint'))),
          h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: load }, tr('refresh'))),
        routes.length === 0
          ? h('p', { className: 'dsho-muted' }, tr('empty'))
          : h('ul', { className: 'dsho-account-items' }, ...routes.map(route =>
            h('li', { key: route.routeId, className: 'dsho-account-line' },
              h('div', { style: { minWidth: 0 } },
                h('strong', null, route.label || route.routeId),
                h('p', { className: 'dsho-muted' }, [
                  `type:${route.channel_type}`,
                  route.channel_id,
                  route.rateLimit ? `${route.rateLimit.max}/${Math.round(route.rateLimit.windowMs / 1000)}s` : null,
                  route.quietHours ? `quiet ${route.quietHours.start}-${route.quietHours.end}` : null,
                ].filter(Boolean).join(' · '))),
              h('div', { className: 'dsho-account-buttons' },
                h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy || disabled, onClick: () => sendTest(route) }, tr('sendTest')),
                h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy || disabled, onClick: () => removeRoute(route.routeId) }, tr('remove'))))))),
      h('form', { className: 'dsho-card dsho-panel', onSubmit: saveRoute },
        h('div', { className: 'dsho-grid' },
          h('div', { className: 'dsho-field' }, h('label', null, tr('channelType')),
            h('select', { value: channelType, onChange: e => setChannelType(e.target.value), disabled: busy || disabled },
              h('option', { value: '1' }, tr('dm')),
              h('option', { value: '2' }, tr('group')),
              h('option', { value: '5' }, tr('topic')))),
          h('div', { className: 'dsho-field' }, h('label', null, tr('channelId')),
            h(Input, { required: true, value: channelId, onChange: e => setChannelId(e.target.value), disabled: busy || disabled })),
          h('div', { className: 'dsho-field' }, h('label', null, tr('label')),
            h(Input, { value: label, onChange: e => setLabel(e.target.value), disabled: busy || disabled })),
          h('div', { className: 'dsho-field' }, h('label', null, tr('maxRate')),
            h(Input, { type: 'number', min: 1, max: 1000, value: maxRate, onChange: e => setMaxRate(e.target.value), disabled: busy || disabled })),
          h('div', { className: 'dsho-field' }, h('label', null, tr('quietStart')),
            h(Input, { placeholder: '23:00', value: quietStart, onChange: e => setQuietStart(e.target.value), disabled: busy || disabled })),
          h('div', { className: 'dsho-field' }, h('label', null, tr('quietEnd')),
            h(Input, { placeholder: '08:00', value: quietEnd, onChange: e => setQuietEnd(e.target.value), disabled: busy || disabled }))),
        h('div', { className: 'dsho-field' }, h('label', null, tr('testText')),
          h(Input, { value: testText, onChange: e => setTestText(e.target.value), disabled: busy || disabled })),
        h('div', { className: 'dsho-account-buttons' },
          h(Button, { type: 'submit', variant: 'primary', size: 'sm', disabled: busy || disabled }, tr('add'))),
        notice && h('p', { role: notice.error ? 'alert' : 'status', className: notice.error ? 'dsho-alert' : 'dsho-account-success' }, notice.text)))
  }
}
