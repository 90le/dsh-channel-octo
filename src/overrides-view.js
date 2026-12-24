import { CHANNEL_TEMPLATES, Field, HEADERS, JSON_HEADERS, Notice, makeTr } from './ui-kit.js'

const dict = {
  title: ['频道差异化覆写', 'Per-channel overrides'],
  hint: ['按群聊/子区单独设置模型、预设、角色提示与进度显示；权限上限始终受账号控制。',
    'Override model, preset, SOUL and progress per channel. Permissions stay clamped to the account ceiling.'],
  templates: ['一键场景模板：', 'Templates: '],
  refresh: ['刷新', 'Refresh'],
  channelId: ['目标频道 ID', 'Channel ID'],
  model: ['模型（provider/model）', 'Model (provider/model)'],
  preset: ['Agent 预设', 'Agent preset'],
  inherit: ['跟随账号默认', 'Follow account default'],
  soul: ['频道专属角色提示（SOUL，可选）', 'Channel SOUL (optional)'],
  progress: ['进度卡展开', 'Progress card'],
  voice: ['自动转写语音', 'Auto-transcribe voice'],
  threadRule: ['子区规则', 'Topic rules'],
  save: ['保存覆写', 'Save'],
  edit: ['编辑', 'Edit'],
  remove: ['移除', 'Remove'],
  empty: ['暂未配置频道覆写。', 'No overrides configured yet.'],
  saved: ['已保存频道覆写。', 'Override saved.'],
  removed: ['已移除频道覆写。', 'Override removed.'],
  failed: ['操作失败，请检查输入格式。', 'Failed. Check input values.'],
  pickKnown: ['从已有会话快速选择', 'Pick known conversation'],
}

export function createOverridesView(React, { Button, Input }) {
  const { createElement: h, useEffect, useState } = React
  return function OverridesView({ accountId, options, request, lang = 'zh', disabled = false }) {
    const tr = makeTr(dict, lang)
    const [data, setData] = useState({ overrides: {}, channels: [] })
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState(null)
    const [form, setForm] = useState({ channelId: '', modelStr: '', agentPreset: '', soul: '', progressExpansion: '', threadRuleMode: '', autoTranscribeVoice: '' })
    const set = patch => setForm(cur => ({ ...cur, ...patch }))

    const load = async () => {
      if (!accountId) return
      setBusy(true)
      try {
        const res = await request(`/accounts/${accountId}/overrides`, { headers: HEADERS })
        setData({ overrides: res.overrides ?? {}, channels: res.channels ?? [] })
      } catch (err) { setNotice({ error: true, text: `${tr('failed')} (${err?.message || ''})` }) }
      finally { setBusy(false) }
    }
    useEffect(() => { void load() }, [accountId])

    const applyTemplate = tpl => {
      set({
        progressExpansion: tpl.override.progressExpansion ?? '',
        soul: tpl.override.soul ?? '',
        autoTranscribeVoice: tpl.override.autoTranscribeVoice === true ? 'true' : '',
      })
    }

    const mutate = async (cid, override, msg) => {
      setBusy(true); setNotice(null)
      try {
        const res = await request(`/accounts/${accountId}/overrides`, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ channelId: cid, override }) })
        setData({ overrides: res.overrides ?? {}, channels: res.channels ?? [] })
        setNotice({ error: false, text: tr(msg) })
      } catch (err) { setNotice({ error: true, text: `${tr('failed')} (${err?.message || ''})` }) }
      finally { setBusy(false) }
    }

    const save = event => {
      event.preventDefault()
      const cid = form.channelId.trim()
      if (!cid) return setNotice({ error: true, text: tr('failed') })
      const override = {}
      const ms = form.modelStr.trim()
      if (ms) {
        const idx = ms.indexOf('/')
        if (idx <= 0 || idx >= ms.length - 1) return setNotice({ error: true, text: tr('failed') })
        override.provider = ms.slice(0, idx); override.model = ms.slice(idx + 1)
      }
      if (form.agentPreset) override.agentPreset = form.agentPreset
      if (form.soul.trim()) override.soul = form.soul.trim()
      if (form.progressExpansion) override.progressExpansion = form.progressExpansion
      if (form.threadRuleMode) override.threadRuleMode = form.threadRuleMode
      if (form.autoTranscribeVoice === 'true') override.autoTranscribeVoice = true
      if (form.autoTranscribeVoice === 'false') override.autoTranscribeVoice = false
      void mutate(cid, override, 'saved')
    }

    const entries = Object.entries(data.overrides ?? {})
    const presets = (options?.agentPresets ?? []).filter(p => p.id)

    return h('section', { className: 'dsho-account-section', 'aria-label': tr('title') },
      h('div', { className: 'dsho-head' },
        h('div', null, h('h3', null, tr('title')), h('p', { className: 'dsho-muted' }, tr('hint'))),
        h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: load }, tr('refresh'))),
      entries.length === 0 ? h('p', { className: 'dsho-muted' }, tr('empty'))
        : h('ul', { className: 'dsho-account-items' }, ...entries.map(([cid, ov]) =>
          h('li', { key: cid, className: 'dsho-account-line' },
            h('div', { style: { minWidth: 0 } }, h('strong', null, cid),
              h('p', { className: 'dsho-muted' }, [ov.provider && ov.model ? `${ov.provider}/${ov.model}` : null, ov.agentPreset ? `preset:${ov.agentPreset}` : null,
                ov.progressExpansion ? `card:${ov.progressExpansion}` : null, ov.autoTranscribeVoice !== undefined ? `voice:${ov.autoTranscribeVoice ? 'on' : 'off'}` : null].filter(Boolean).join(' · ') || tr('inherit'))),
            h('div', { className: 'dsho-account-buttons' },
              h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy || disabled, onClick: () => setForm({
                channelId: cid, modelStr: ov.provider && ov.model ? `${ov.provider}/${ov.model}` : '', agentPreset: ov.agentPreset ?? '',
                soul: ov.soul ?? '', progressExpansion: ov.progressExpansion ?? '', threadRuleMode: ov.threadRuleMode ?? '',
                autoTranscribeVoice: ov.autoTranscribeVoice === true ? 'true' : ov.autoTranscribeVoice === false ? 'false' : '',
              }) }, tr('edit')),
              h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy || disabled, onClick: () => mutate(cid, null, 'removed') }, tr('remove')))))),
      h('form', { className: 'dsho-panel dsho-card', onSubmit: save },
        h('div', { className: 'dsho-account-buttons' },
          h('span', { className: 'dsho-muted' }, tr('templates')),
          ...CHANNEL_TEMPLATES.map(tpl => h(Button, { key: tpl.id, type: 'button', size: 'sm', variant: 'outline', disabled: busy || disabled, onClick: () => applyTemplate(tpl) }, tpl.label[lang === 'zh' ? 0 : 1]))),
        data.channels?.length > 0 && Field(React, tr('pickKnown'),
          h('select', { value: '', onChange: e => e.target.value && set({ channelId: e.target.value }) },
            h('option', { value: '' }, '—'), ...data.channels.map(ch => h('option', { key: `${ch.channelType}:${ch.channelId}`, value: ch.channelId }, ch.channelId)))),
        h('div', { className: 'dsho-grid' },
          Field(React, tr('channelId'), h(Input, { value: form.channelId, onChange: e => set({ channelId: e.target.value }), placeholder: 'group_id / thread_id', disabled: busy || disabled })),
          Field(React, tr('model'), h(Input, { value: form.modelStr, onChange: e => set({ modelStr: e.target.value }), placeholder: 'openai/gpt-4o', disabled: busy || disabled })),
          Field(React, tr('preset'), h('select', { value: form.agentPreset, onChange: e => set({ agentPreset: e.target.value }), disabled: busy || disabled },
            h('option', { value: '' }, tr('inherit')), ...presets.map(p => h('option', { key: p.id, value: p.id }, p.label || p.id)))),
          Field(React, tr('progress'), h('select', { value: form.progressExpansion, onChange: e => set({ progressExpansion: e.target.value }), disabled: busy || disabled },
            h('option', { value: '' }, tr('inherit')), h('option', { value: 'collapsed' }, 'collapsed'), h('option', { value: 'list' }, 'list'), h('option', { value: 'all' }, 'all'))),
          Field(React, tr('threadRule'), h('select', { value: form.threadRuleMode, onChange: e => set({ threadRuleMode: e.target.value }), disabled: busy || disabled },
            h('option', { value: '' }, tr('inherit')), h('option', { value: 'thread-only' }, 'thread-only'), h('option', { value: 'inherit-group' }, 'inherit-group'))),
          Field(React, tr('voice'), h('select', { value: form.autoTranscribeVoice, onChange: e => set({ autoTranscribeVoice: e.target.value }), disabled: busy || disabled },
            h('option', { value: '' }, tr('inherit')), h('option', { value: 'true' }, 'on'), h('option', { value: 'false' }, 'off')))),
        Field(React, tr('soul'), h('textarea', { rows: 2, value: form.soul, onChange: e => set({ soul: e.target.value }), disabled: busy || disabled })),
        h('div', { className: 'dsho-account-buttons' }, h(Button, { type: 'submit', variant: 'primary', size: 'sm', disabled: busy || disabled }, tr('save'))),
        Notice(React, notice)))
  }
}
