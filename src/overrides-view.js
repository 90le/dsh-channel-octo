const headers = { 'Content-Type': 'application/json', 'x-dsh-octo-client': '1' }

const captions = {
  title: ['频道差异化覆写', 'Per-channel overrides'],
  hint: ['按群聊、子区或私聊单独覆盖模型、预设、角色提示与进度显示；权限与工具上限始终受账号天花板钳制。',
    'Override model, preset, SOUL prompt and progress per channel. Permissions and tool scope are always clamped to the account ceiling.'],
  refresh: ['刷新', 'Refresh'],
  channelId: ['目标频道 ID', 'Channel ID'],
  model: ['模型覆盖（provider/model，留空不覆盖）', 'Model override (provider/model, blank to inherit)'],
  preset: ['Agent 预设覆盖', 'Agent preset override'],
  inherit: ['跟随账号默认', 'Follow account default'],
  soul: ['频道专属 SOUL 补充（可选）', 'Channel SOUL supplement (optional)'],
  progress: ['进度卡展开', 'Progress card expansion'],
  voice: ['自动转写语音', 'Auto-transcribe voice'],
  threadRule: ['子区规则模式', 'Topic rule mode'],
  save: ['保存覆写', 'Save override'],
  remove: ['移除', 'Remove'],
  empty: ['暂未配置频道覆写。', 'No channel overrides configured yet.'],
  saved: ['已保存频道覆写。', 'Channel override saved.'],
  removed: ['已移除频道覆写。', 'Channel override removed.'],
  failed: ['操作未完成，请检查格式。', 'Could not save override. Check input values.'],
  invalidChannel: ['请输入有效的频道 ID。', 'Enter a valid channel ID.'],
  invalidModel: ['模型格式须为 provider/model。', 'Model format must be provider/model.'],
  pickKnown: ['从已知会话快速选择', 'Pick from known conversations'],
}

export function createOverridesView(React, { Button, Input }) {
  const { createElement: h, useEffect, useState } = React
  const talk = lang => key => (captions[key] || [key, key])[lang === 'zh' ? 0 : 1]

  return function OverridesView({ accountId, options, request, lang = 'zh', disabled = false }) {
    const tr = talk(lang)
    const [data, setData] = useState({ overrides: {}, channels: [] })
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState(null)
    const [channelId, setChannelId] = useState('')
    const [modelStr, setModelStr] = useState('')
    const [agentPreset, setAgentPreset] = useState('')
    const [soul, setSoul] = useState('')
    const [progressExpansion, setProgressExpansion] = useState('')
    const [threadRuleMode, setThreadRuleMode] = useState('')
    const [autoTranscribeVoice, setAutoTranscribeVoice] = useState('')

    const load = async () => {
      if (!accountId) return
      setBusy(true)
      try {
        const res = await request('/accounts/' + accountId + '/overrides', { headers: { 'x-dsh-octo-client': '1' } })
        setData({ overrides: res.overrides ?? {}, channels: res.channels ?? [] })
      } catch (err) {
        setNotice({ error: true, text: tr('failed') + (err?.message ? ` (${err.message})` : '') })
      } finally { setBusy(false) }
    }

    useEffect(() => { void load() }, [accountId])

    const save = async event => {
      event.preventDefault()
      const cid = channelId.trim()
      if (!cid) { setNotice({ error: true, text: tr('invalidChannel') }); return }
      const override = {}
      const trimmedModel = modelStr.trim()
      if (trimmedModel) {
        const idx = trimmedModel.indexOf('/')
        if (idx <= 0 || idx >= trimmedModel.length - 1) {
          setNotice({ error: true, text: tr('invalidModel') })
          return
        }
        override.provider = trimmedModel.slice(0, idx)
        override.model = trimmedModel.slice(idx + 1)
      }
      if (agentPreset) override.agentPreset = agentPreset
      if (soul.trim()) override.soul = soul.trim()
      if (progressExpansion) override.progressExpansion = progressExpansion
      if (threadRuleMode) override.threadRuleMode = threadRuleMode
      if (autoTranscribeVoice === 'true') override.autoTranscribeVoice = true
      if (autoTranscribeVoice === 'false') override.autoTranscribeVoice = false
      setBusy(true); setNotice(null)
      try {
        const res = await request('/accounts/' + accountId + '/overrides', {
          method: 'PUT', headers, body: JSON.stringify({ channelId: cid, override }),
        })
        setData({ overrides: res.overrides ?? {}, channels: res.channels ?? [] })
        setNotice({ error: false, text: tr('saved') })
      } catch (err) {
        setNotice({ error: true, text: tr('failed') + (err?.message ? ` (${err.message})` : '') })
      } finally { setBusy(false) }
    }

    const remove = async cid => {
      setBusy(true); setNotice(null)
      try {
        const res = await request('/accounts/' + accountId + '/overrides', {
          method: 'PUT', headers, body: JSON.stringify({ channelId: cid, override: null }),
        })
        setData({ overrides: res.overrides ?? {}, channels: res.channels ?? [] })
        setNotice({ error: false, text: tr('removed') })
      } catch (err) {
        setNotice({ error: true, text: tr('failed') + (err?.message ? ` (${err.message})` : '') })
      } finally { setBusy(false) }
    }

    const editExisting = (cid, ov) => {
      setChannelId(cid)
      setModelStr(ov.provider && ov.model ? `${ov.provider}/${ov.model}` : '')
      setAgentPreset(ov.agentPreset ?? '')
      setSoul(ov.soul ?? '')
      setProgressExpansion(ov.progressExpansion ?? '')
      setThreadRuleMode(ov.threadRuleMode ?? '')
      setAutoTranscribeVoice(ov.autoTranscribeVoice === true ? 'true' : ov.autoTranscribeVoice === false ? 'false' : '')
    }

    const entries = Object.entries(data.overrides ?? {})
    const presets = options?.agentPresets ?? []

    return h('section', { className: 'dsho-account-section', 'aria-label': tr('title') },
      h('div', { className: 'dsho-head' },
        h('div', null, h('h3', null, tr('title')), h('p', { className: 'dsho-muted' }, tr('hint'))),
        h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: load }, tr('refresh'))),
      entries.length === 0
        ? h('p', { className: 'dsho-muted' }, tr('empty'))
        : h('ul', { className: 'dsho-account-items' }, ...entries.map(([cid, ov]) =>
          h('li', { key: cid, className: 'dsho-account-line' },
            h('div', { style: { minWidth: 0 } },
              h('strong', null, cid),
              h('p', { className: 'dsho-muted' }, [
                ov.provider && ov.model ? `${ov.provider}/${ov.model}` : null,
                ov.agentPreset ? `preset:${ov.agentPreset}` : null,
                ov.progressExpansion ? `card:${ov.progressExpansion}` : null,
                ov.threadRuleMode ? `rules:${ov.threadRuleMode}` : null,
                ov.autoTranscribeVoice !== undefined ? `voice:${ov.autoTranscribeVoice ? 'on' : 'off'}` : null,
              ].filter(Boolean).join(' · ') || tr('inherit'))),
            h('div', { className: 'dsho-account-buttons' },
              h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy || disabled, onClick: () => editExisting(cid, ov) }, '编辑'),
              h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy || disabled, onClick: () => remove(cid) }, tr('remove')))))),
      h('form', { className: 'dsho-panel dsho-card', onSubmit: save },
        data.channels?.length > 0 && h('div', { className: 'dsho-field' },
          h('label', null, tr('pickKnown')),
          h('select', { value: '', onChange: e => { if (e.target.value) setChannelId(e.target.value) } },
            h('option', { value: '' }, '—'),
            ...data.channels.map(ch => h('option', { key: `${ch.channelType}:${ch.channelId}`, value: ch.channelId }, ch.channelId)))),
        h('div', { className: 'dsho-grid' },
          h('div', { className: 'dsho-field' }, h('label', null, tr('channelId')),
            h(Input, { value: channelId, onChange: e => setChannelId(e.target.value), placeholder: 'group_id / thread_id', disabled: busy || disabled })),
          h('div', { className: 'dsho-field' }, h('label', null, tr('model')),
            h(Input, { value: modelStr, onChange: e => setModelStr(e.target.value), placeholder: 'openai/gpt-4o', disabled: busy || disabled })),
          h('div', { className: 'dsho-field' }, h('label', null, tr('preset')),
            h('select', { value: agentPreset, onChange: e => setAgentPreset(e.target.value), disabled: busy || disabled },
              h('option', { value: '' }, tr('inherit')),
              ...presets.filter(p => p.id).map(p => h('option', { key: p.id, value: p.id }, p.label || p.id)))),
          h('div', { className: 'dsho-field' }, h('label', null, tr('progress')),
            h('select', { value: progressExpansion, onChange: e => setProgressExpansion(e.target.value), disabled: busy || disabled },
              h('option', { value: '' }, tr('inherit')),
              h('option', { value: 'collapsed' }, 'collapsed'),
              h('option', { value: 'list' }, 'list'),
              h('option', { value: 'all' }, 'all'))),
          h('div', { className: 'dsho-field' }, h('label', null, tr('threadRule')),
            h('select', { value: threadRuleMode, onChange: e => setThreadRuleMode(e.target.value), disabled: busy || disabled },
              h('option', { value: '' }, tr('inherit')),
              h('option', { value: 'thread-only' }, 'thread-only'),
              h('option', { value: 'inherit-group' }, 'inherit-group'))),
          h('div', { className: 'dsho-field' }, h('label', null, tr('voice')),
            h('select', { value: autoTranscribeVoice, onChange: e => setAutoTranscribeVoice(e.target.value), disabled: busy || disabled },
              h('option', { value: '' }, tr('inherit')),
              h('option', { value: 'true' }, 'on'),
              h('option', { value: 'false' }, 'off')))),
        h('div', { className: 'dsho-field' }, h('label', null, tr('soul')),
          h('textarea', { rows: 2, value: soul, onChange: e => setSoul(e.target.value), disabled: busy || disabled })),
        h('div', { className: 'dsho-account-buttons' },
          h(Button, { type: 'submit', variant: 'primary', size: 'sm', disabled: busy || disabled }, tr('save'))),
        notice && h('p', { role: notice.error ? 'alert' : 'status', className: notice.error ? 'dsho-alert' : 'dsho-account-success' }, notice.text)))
  }
}
