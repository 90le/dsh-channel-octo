import { CHANNEL_TEMPLATES, Field, HEADERS, JSON_HEADERS, Notice, makeTr } from './ui-kit.js'

const dict = {
  title: ['按群单独定制（可选）', 'Per-channel overrides (optional)'],
  hint: ['给不同的群聊或子区单独选模型、风格和进度显示，支持添加任意多个；权限上限始终受账号控制。',
    'Customize model, persona and progress for as many groups or topics as you need. Permissions stay safely clamped.'],
  countBadge: ['已定制 {n} 个', '{n} customized'],
  fetchBtn: ['拉取 Bot 群聊', 'Fetch bot groups'],
  fetching: ['拉取中…', 'Fetching…'],
  addBtn: ['+ 添加群/子区定制', '+ Add channel override'],
  editTitle: ['编辑群/子区定制', 'Edit channel override'],
  addTitle: ['添加新的群/子区定制', 'Add channel override'],
  step1: ['① 选择要定制的群聊或子区', '① Choose a group or topic'],
  step2: ['② 套用一键场景模板（可选）', '② Apply a quick template (optional)'],
  step3: ['③ 自定义参数（留空即跟随账号默认）', '③ Custom settings (blank = follow default)'],
  searchPlaceholder: ['搜索群名称或 ID…', 'Search group name or ID…'],
  filterAll: ['全部', 'All'],
  filterGroup: ['群聊', 'Groups'],
  filterTopic: ['子区', 'Topics'],
  filterDm: ['私聊', 'DMs'],
  liveTag: ['Bot 已加入', 'Joined'],
  localTag: ['历史会话', 'Recent'],
  emptyLive: ['暂未拉取到群聊，可点击「拉取 Bot 群聊」或展开下方手动填写 ID。', 'No groups found. Click Fetch bot groups or enter an ID manually below.'],
  manualToggle: ['手动填写群 ID 或子区地址', 'Enter channel ID manually'],
  channelId: ['目标频道 ID', 'Channel ID'],
  model: ['指定模型', 'Model'],
  modelCustom: ['自定义模型（provider/model）', 'Custom model (provider/model)'],
  preset: ['工作模式（Agent 预设）', 'Agent preset'],
  inherit: ['跟随账号默认', 'Follow account default'],
  soul: ['频道专属角色提示（可选）', 'Channel persona / SOUL (optional)'],
  progress: ['进度卡片展示方式', 'Progress card display'],
  progCollapsed: ['默认折叠（推荐）', 'Collapsed (recommended)'],
  progList: ['展开步骤列表', 'Expand step list'],
  progAll: ['全部展开', 'Expand all'],
  voice: ['收到语音时自动转文字', 'Auto-transcribe voice messages'],
  voiceOn: ['开启', 'On'],
  voiceOff: ['关闭', 'Off'],
  threadRule: ['子区规则继承方式', 'Topic rule inheritance'],
  threadOnly: ['仅使用子区自己的规则', 'Topic rules only'],
  threadInherit: ['继承父群规则（子区优先）', 'Inherit group rules (topic wins)'],
  saveClose: ['保存并关闭', 'Save & close'],
  saveNext: ['保存并继续添加', 'Save & add another'],
  cancel: ['取消', 'Cancel'],
  edit: ['编辑', 'Edit'],
  remove: ['删除', 'Remove'],
  empty: ['目前还没有定制任何群聊，所有群都使用默认设置。点击右上角「+ 添加群/子区定制」即可开始。',
    'No channel overrides yet. Click "+ Add channel override" above to customize a group or topic.'],
  saved: ['已保存定制。', 'Override saved.'],
  removed: ['已删除定制。', 'Override removed.'],
  fetchedOk: ['已获取 {n} 个 Bot 关联频道。', 'Loaded {n} channel(s) for this bot.'],
  fetchedLocalOnly: ['当前仅显示本地历史会话（Bot 未在线或为私聊应用 Bot）。', 'Showing local recent conversations only.'],
  failed: ['操作失败，请检查输入或重试。', 'Failed. Check inputs and retry.'],
  needChannel: ['请先选择一个群聊/子区，或手动填写频道 ID。', 'Select a channel or enter an ID first.'],
  dm: ['私聊', 'DM'],
  group: ['群聊', 'Group'],
  topic: ['子区', 'Topic'],
}

const EMPTY_FORM = {
  channelId: '',
  modelStr: '',
  agentPreset: '',
  soul: '',
  progressExpansion: '',
  threadRuleMode: '',
  autoTranscribeVoice: '',
}

export function createOverridesView(React, { Button, Input }) {
  const { createElement: h, useEffect, useState } = React
  return function OverridesView({ accountId, options, request, lang = 'zh', disabled = false }) {
    const tr = makeTr(dict, lang)
    const [overrides, setOverrides] = useState({})
    const [channels, setChannels] = useState([])
    const [busy, setBusy] = useState('')
    const [notice, setNotice] = useState(null)
    const [editorOpen, setEditorOpen] = useState(false)
    const [editingId, setEditingId] = useState('')
    const [form, setForm] = useState(EMPTY_FORM)
    const [query, setQuery] = useState('')
    const [kindFilter, setKindFilter] = useState('all')
    const set = patch => setForm(cur => ({ ...cur, ...patch }))

    const typeLabel = t => Number(t) === 1 ? tr('dm') : Number(t) === 5 ? tr('topic') : tr('group')
    const progLabel = v => v === 'collapsed' ? tr('progCollapsed') : v === 'list' ? tr('progList') : v === 'all' ? tr('progAll') : v
    const modelChoiceVal = (p, m) => (p && m ? `${p}/${m}` : '')

    const loadAll = async (refreshLive = false) => {
      if (!accountId) return
      setBusy(refreshLive ? 'fetch' : 'load')
      if (refreshLive) setNotice(null)
      try {
        const [ovRes, chRes] = await Promise.all([
          request(`/accounts/${accountId}/overrides`, { headers: HEADERS }),
          request(`/accounts/${accountId}/channels${refreshLive ? '?refresh=1' : ''}`, { headers: HEADERS }).catch(() => null),
        ])
        setOverrides(ovRes?.overrides ?? {})
        const list = Array.isArray(chRes?.channels) ? chRes.channels : (Array.isArray(ovRes?.channels) ? ovRes.channels : [])
        setChannels(list)
        if (refreshLive) {
          setNotice({
            error: false,
            text: chRes?.liveFetched
              ? tr('fetchedOk').replace('{n}', String(list.length))
              : tr('fetchedLocalOnly'),
          })
        }
      } catch (err) {
        setNotice({ error: true, text: `${tr('failed')}${err?.message ? ` (${err.message})` : ''}` })
      } finally {
        setBusy('')
      }
    }
    useEffect(() => { void loadAll(false) }, [accountId])

    const channelMap = new Map(channels.map(c => [c.channelId, c]))

    const openAdd = () => {
      setEditingId('')
      setForm(EMPTY_FORM)
      setNotice(null)
      setEditorOpen(true)
    }

    const openEdit = (cid, ov) => {
      setEditingId(cid)
      setForm({
        channelId: cid,
        modelStr: modelChoiceVal(ov.provider, ov.model),
        agentPreset: ov.agentPreset ?? '',
        soul: ov.soul ?? '',
        progressExpansion: ov.progressExpansion ?? '',
        threadRuleMode: ov.threadRuleMode ?? '',
        autoTranscribeVoice: ov.autoTranscribeVoice === true ? 'true' : ov.autoTranscribeVoice === false ? 'false' : '',
      })
      setNotice(null)
      setEditorOpen(true)
    }

    const applyTemplate = tpl => {
      set({
        progressExpansion: tpl.override.progressExpansion ?? '',
        soul: tpl.override.soul ?? '',
        autoTranscribeVoice: tpl.override.autoTranscribeVoice === true ? 'true' : '',
      })
    }

    const mutate = async (cid, override, msg) => {
      setBusy('save'); setNotice(null)
      try {
        const res = await request(`/accounts/${accountId}/overrides`, {
          method: 'PUT',
          headers: JSON_HEADERS,
          body: JSON.stringify({ channelId: cid, override }),
        })
        setOverrides(res?.overrides ?? {})
        setNotice({ error: false, text: tr(msg) })
        return true
      } catch (err) {
        setNotice({ error: true, text: `${tr('failed')}${err?.message ? ` (${err.message})` : ''}` })
        return false
      } finally {
        setBusy('')
      }
    }

    const submit = async keepOpen => {
      const cid = form.channelId.trim()
      if (!cid) return setNotice({ error: true, text: tr('needChannel') })
      const override = {}
      const ms = form.modelStr.trim()
      if (ms) {
        const idx = ms.indexOf('/')
        if (idx <= 0 || idx >= ms.length - 1) return setNotice({ error: true, text: tr('failed') })
        override.provider = ms.slice(0, idx)
        override.model = ms.slice(idx + 1)
      }
      if (form.agentPreset) override.agentPreset = form.agentPreset
      if (form.soul.trim()) override.soul = form.soul.trim()
      if (form.progressExpansion) override.progressExpansion = form.progressExpansion
      if (form.threadRuleMode) override.threadRuleMode = form.threadRuleMode
      if (form.autoTranscribeVoice === 'true') override.autoTranscribeVoice = true
      if (form.autoTranscribeVoice === 'false') override.autoTranscribeVoice = false
      const ok = await mutate(cid, override, 'saved')
      if (!ok) return
      if (keepOpen) {
        setEditingId('')
        setForm(EMPTY_FORM)
      } else {
        setEditorOpen(false)
        setEditingId('')
      }
    }

    const entries = Object.entries(overrides ?? {})
    const presets = (options?.agentPresets ?? []).filter(p => p.id && p.id !== 'octo-text')
    const models = Array.isArray(options?.models) ? options.models : []
    const q = query.trim().toLowerCase()
    const filteredChannels = channels.filter(c => {
      if (kindFilter !== 'all' && String(c.channelType) !== kindFilter) return false
      if (!q) return true
      return [c.name, c.groupName, c.channelId].some(v => String(v ?? '').toLowerCase().includes(q))
    })

    return h('section', { className: 'dsho-panel', 'aria-label': tr('title') },
      h('div', { className: 'dsho-head' },
        h('div', null,
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            h('h3', { style: { margin: 0 } }, tr('title')),
            h('span', { className: 'dsho-pill' }, tr('countBadge').replace('{n}', String(entries.length)))),
          h('p', { className: 'dsho-muted', style: { marginTop: 3 } }, tr('hint'))),
        h('div', { className: 'dsho-account-buttons' },
          h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !!busy || disabled, onClick: () => loadAll(true) },
            busy === 'fetch' ? tr('fetching') : tr('fetchBtn')),
          h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: !!busy || disabled, onClick: openAdd }, tr('addBtn')))),

      Notice(React, notice),

      editorOpen && h('div', { className: 'dsho-card dsho-panel', style: { gap: 16 } },
        h('div', { className: 'dsho-head' },
          h('h3', { style: { margin: 0 } }, editingId ? tr('editTitle') : tr('addTitle')),
          h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !!busy, onClick: () => setEditorOpen(false) }, tr('cancel'))),

        h('div', { className: 'dsho-editor-card' },
          h('h4', null, tr('step1')),
          h('div', { className: 'dsho-picker-bar' },
            h(Input, {
              type: 'search',
              value: query,
              placeholder: tr('searchPlaceholder'),
              onChange: e => setQuery(e.target.value),
              style: { flex: '1 1 180px', minWidth: 0 },
            }),
            h('div', { className: 'dsho-filters' },
              ...[['all', 'filterAll'], ['2', 'filterGroup'], ['5', 'filterTopic'], ['1', 'filterDm']].map(([val, lbl]) =>
                h(Button, {
                  key: val,
                  type: 'button',
                  size: 'sm',
                  variant: kindFilter === val ? 'primary' : 'outline',
                  onClick: () => setKindFilter(val),
                }, tr(lbl))))),
          filteredChannels.length > 0
            ? h('div', { className: 'dsho-picker-list' }, ...filteredChannels.map(ch => {
                const selected = form.channelId === ch.channelId
                const label = ch.name || (ch.groupName ? `${ch.groupName} / ${typeLabel(ch.channelType)}` : ch.channelId)
                return h('button', {
                  key: `${ch.channelType}:${ch.channelId}`,
                  type: 'button',
                  className: 'dsho-picker-item' + (selected ? ' is-selected' : ''),
                  onClick: () => set({ channelId: ch.channelId }),
                },
                h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 } },
                  h('strong', null, label),
                  h('span', { className: 'dsho-pill' }, typeLabel(ch.channelType))),
                h('span', null, `${ch.source === 'live' ? tr('liveTag') : tr('localTag')} · ${ch.channelId}`))
              }))
            : h('p', { className: 'dsho-muted' }, tr('emptyLive')),
          h('details', { open: Boolean(editingId && !channelMap.has(editingId)) },
            h('summary', { style: { cursor: 'pointer', fontSize: 12, color: 'var(--dsho-muted)' } }, tr('manualToggle')),
            h('div', { style: { marginTop: 8 } },
              Field(React, tr('channelId'), h(Input, {
                value: form.channelId,
                placeholder: 'group_id / group_id____topic_id',
                onChange: e => set({ channelId: e.target.value }),
                disabled: !!busy || disabled,
              }))))),

        h('div', { className: 'dsho-editor-card' },
          h('h4', null, tr('step2')),
          h('div', { className: 'dsho-cap-grid' }, ...CHANNEL_TEMPLATES.map(tpl =>
            h('button', {
              key: tpl.id,
              type: 'button',
              className: 'dsho-picker-item',
              disabled: !!busy || disabled,
              onClick: () => applyTemplate(tpl),
            },
            h('strong', null, tpl.label[lang === 'zh' ? 0 : 1]),
            tpl.desc && h('span', { style: { whiteSpace: 'normal' } }, tpl.desc[lang === 'zh' ? 0 : 1]))))),

        h('div', { className: 'dsho-editor-card' },
          h('h4', null, tr('step3')),
          h('div', { className: 'dsho-grid' },
            models.length > 0
              ? Field(React, tr('model'), h('select', { value: form.modelStr, onChange: e => set({ modelStr: e.target.value }), disabled: !!busy || disabled },
                  h('option', { value: '' }, tr('inherit')),
                  ...models.map(m => {
                    const val = modelChoiceVal(m.provider, m.model)
                    return h('option', { key: val, value: val }, `${m.label || m.model} · ${m.provider}`)
                  })))
              : Field(React, tr('modelCustom'), h(Input, { value: form.modelStr, placeholder: 'deepseek/deepseek-chat', onChange: e => set({ modelStr: e.target.value }), disabled: !!busy || disabled })),
            Field(React, tr('preset'), h('select', { value: form.agentPreset, onChange: e => set({ agentPreset: e.target.value }), disabled: !!busy || disabled },
              h('option', { value: '' }, tr('inherit')),
              ...presets.map(p => h('option', { key: p.id, value: p.id }, p.label || p.id)))),
            Field(React, tr('progress'), h('select', { value: form.progressExpansion, onChange: e => set({ progressExpansion: e.target.value }), disabled: !!busy || disabled },
              h('option', { value: '' }, tr('inherit')),
              h('option', { value: 'collapsed' }, tr('progCollapsed')),
              h('option', { value: 'list' }, tr('progList')),
              h('option', { value: 'all' }, tr('progAll')))),
            Field(React, tr('threadRule'), h('select', { value: form.threadRuleMode, onChange: e => set({ threadRuleMode: e.target.value }), disabled: !!busy || disabled },
              h('option', { value: '' }, tr('inherit')),
              h('option', { value: 'inherit-group' }, tr('threadInherit')),
              h('option', { value: 'thread-only' }, tr('threadOnly')))),
            Field(React, tr('voice'), h('select', { value: form.autoTranscribeVoice, onChange: e => set({ autoTranscribeVoice: e.target.value }), disabled: !!busy || disabled },
              h('option', { value: '' }, tr('inherit')),
              h('option', { value: 'true' }, tr('voiceOn')),
              h('option', { value: 'false' }, tr('voiceOff'))))),
          Field(React, tr('soul'), h('textarea', { rows: 2, value: form.soul, onChange: e => set({ soul: e.target.value }), disabled: !!busy || disabled }))),

        h('div', { className: 'dsho-account-buttons', style: { justifyContent: 'flex-end' } },
          h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !!busy, onClick: () => setEditorOpen(false) }, tr('cancel')),
          h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !!busy || disabled, onClick: () => submit(true) }, tr('saveNext')),
          h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: !!busy || disabled, onClick: () => submit(false) }, tr('saveClose')))),

      entries.length === 0
        ? h('div', { className: 'dsho-empty' }, h('p', { className: 'dsho-muted' }, tr('empty')))
        : h('div', { className: 'dsho-panel' }, ...entries.map(([cid, ov]) => {
            const info = channelMap.get(cid)
            const displayName = info?.name || cid
            const tags = [
              ov.provider && ov.model ? `${ov.provider}/${ov.model}` : null,
              ov.agentPreset || null,
              ov.progressExpansion ? progLabel(ov.progressExpansion) : null,
              ov.threadRuleMode ? (ov.threadRuleMode === 'thread-only' ? tr('threadOnly') : tr('threadInherit')) : null,
              ov.autoTranscribeVoice !== undefined ? `${tr('voice')}: ${tr(ov.autoTranscribeVoice ? 'voiceOn' : 'voiceOff')}` : null,
            ].filter(Boolean)
            return h('div', { key: cid, className: 'dsho-override-card' },
              h('div', { className: 'dsho-override-meta' },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                  info && h('span', { className: 'dsho-pill' }, typeLabel(info.channelType)),
                  h('strong', null, displayName),
                  displayName !== cid && h('span', { className: 'dsho-muted', style: { fontSize: 11 } }, cid)),
                h('div', { className: 'dsho-tag-row' },
                  ...(tags.length ? tags : [tr('inherit')]).map(tag => h('span', { key: tag, className: 'dsho-pill' }, tag)))),
              h('div', { className: 'dsho-account-buttons' },
                h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !!busy || disabled, onClick: () => openEdit(cid, ov) }, tr('edit')),
                h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !!busy || disabled, onClick: () => mutate(cid, null, 'removed') }, tr('remove'))))
          })))
  }
}
