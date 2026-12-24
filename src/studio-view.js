import { createAccountView } from './account-view.js'
import { createProactiveView } from './proactive-view.js'
import { createOpsView } from './ops-view.js'
import { createEcoView } from './eco-view.js'
import { createOverridesView } from './overrides-view.js'
import {
  ChoiceCards,
  HEADERS,
  JSON_HEADERS,
  Notice,
  SectionHeader,
  StatCard,
  StepItem,
  UI_KIT_STYLES,
  makeTr,
} from './ui-kit.js'

const dict = {
  title: ['Octo 工作台', 'Octo Studio'],
  subtitle: ['把 Octo 机器人接入你的工作区，一站式管理规则、推送、生态工具与健康检查。', 'Connect Octo bots to your workspace and manage rules, push, tools and health in one place.'],
  openChannels: ['查看 Octo 会话', 'Open Octo chats'],
  botPicker: ['当前管理', 'Active bot'],
  navLabel: ['Octo 工作台导航', 'Octo Studio navigation'],
  tab_overview: ['总览与上手', 'Overview'],
  tab_bots: ['机器人与规则', 'Bots & rules'],
  tab_proactive: ['主动推送', 'Proactive push'],
  tab_eco: ['生态工具箱', 'Eco tools'],
  tab_ops: ['健康与运维', 'Health & ops'],
  // KPI cards
  kpiBots: ['在线机器人', 'Online bots'],
  kpiBotsSub: ['共 {total} 个已配置', '{total} configured'],
  kpiTurns: ['24 小时回复', 'Replies (24h)'],
  kpiSpeed: ['平均首字 {ms}ms', 'Avg TTFT {ms}ms'],
  kpiNoSpeed: ['等待首条对话', 'Waiting for first chat'],
  kpiActive: ['正在处理', 'In progress'],
  kpiActiveSub: ['多频道可同时运行', 'Parallel across channels'],
  kpiAttention: ['需要留意', 'Needs attention'],
  kpiAttentionOk: ['运行平稳', 'All smooth'],
  kpiAttentionSub: ['点击前往处理队列', 'Click to review'],
  // Onboarding
  guideTitle: ['3 步轻松上手', '3-step quick start'],
  guideSub: ['跟着下面的清单完成设置，小白也能 30 秒让机器人上线。', 'Follow these three steps to get your bot running in under a minute.'],
  allReadyTitle: ['一切就绪！你的 Octo 工作台已正常运行', 'All set! Your Octo Studio is ready'],
  showSteps: ['展开清单', 'Show checklist'],
  hideSteps: ['收起', 'Hide'],
  step1Title: ['连接你的第一个 Octo 机器人', 'Connect your first Octo bot'],
  step1Desc: ['在「机器人与规则」中点击「添加账号」，粘贴 Octo Bot 令牌即可。', 'Open Bots & rules, click Add account and paste your Octo bot token.'],
  step1Done: ['已连接 {n} 个机器人。', '{n} bot(s) connected.'],
  step1Btn: ['去连接', 'Connect'],
  step2Title: ['设置谁能找机器人聊天', 'Choose who can chat'],
  step2Desc: ['决定哪些群聊和好友可以触发回复，默认已开启安全保护。', 'Control allowed groups and mentions with safe defaults enabled.'],
  step2Done: ['已应用当前频道规则。', 'Channel rules are active.'],
  step2Btn: ['调整规则', 'Edit rules'],
  step3Title: ['安装 Octo CLI 生态工具（可选）', 'Install Octo CLI tools (optional)'],
  step3Desc: ['安装后，机器人还能读写在线文档、网盘、Loop 任务和邮件。', 'Unlocks Docs, Drive, Loop tasks and Mail for your bot.'],
  step3Done: ['已检测到 Octo CLI{ver}。', 'Octo CLI ready{ver}.'],
  step3Btn: ['一键安装', 'Install'],
  // Tips & quick actions
  tipText: ['第一次使用？只需在「机器人与规则」里绑定 Bot 令牌，私聊发一句「你好」就能开始对话。', 'New here? Bind a bot token in Bots & rules, then send a direct message to start chatting.'],
  quickTitle: ['常用快捷入口', 'Quick actions'],
  qAddBot: ['管理机器人', 'Manage bots'],
  qPush: ['发一条测试推送', 'Send test push'],
  qEco: ['检查生态工具', 'Check eco tools'],
  qDoctor: ['运行健康体检', 'Run health check'],
  // Beginner rule cards
  rulesTitle: ['快速回复规则', 'Quick reply rules'],
  rulesSub: ['用通俗选项决定机器人在哪里、什么时候回答消息。修改后从下一条消息起生效。', 'Pick plain options for where and when the bot replies. Applies to the next message.'],
  appScope: ['这是一个应用 Bot（仅支持私聊），群聊与触发范围由 Octo 平台统一管理。', 'This is an App Bot (DM-only). Scope is managed by Octo.'],
  whoCanUse: ['哪些群聊和子区可以触发机器人？', 'Which groups and topics can use this bot?'],
  routeJoinedTitle: ['Bot 已加入的所有群和子区', 'All joined groups & topics'],
  routeJoinedDesc: ['推荐小白使用，拉机器人进群即可对话。', 'Recommended. Just invite the bot to a group.'],
  routeListTitle: ['仅允许指定白名单频道', 'Allowlisted channels only'],
  routeListDesc: ['适合正式环境，手动填写允许的群 ID 或子区地址。', 'For controlled environments. Specify exact IDs below.'],
  allowedGroups: ['允许的群聊 ID（每行一个）', 'Allowed group IDs (one per line)'],
  allowedThreads: ['允许的子区地址（每行一个，格式：群 ID____子区 ID）', 'Allowed topic addresses (groupId____topicId)'],
  whenReply: ['群聊里什么时候回复？', 'When should it reply in groups?'],
  mentionReqTitle: ['有人 @ 机器人时才回复', 'Only when @mentioned'],
  mentionReqDesc: ['最安静、不容易打扰群成员（推荐）。', 'Quiet and predictable (recommended).'],
  mentionOctoTitle: ['跟随 Octo 平台设置（可免 @）', 'Follow Octo setting (no @ needed)'],
  mentionOctoDesc: ['需要 WebSocket 长连接支持，适合专属协作群。', 'Requires WebSocket. Good for dedicated bot groups.'],
  threadModeTitle: ['子区（话题）如何继承规则？', 'How should topics inherit rules?'],
  threadInheritTitle: ['继承父群规则，子区优先', 'Inherit group rules (topic wins)'],
  threadInheritDesc: ['省心推荐：子区没单独写规则时自动沿用群规则。', 'Topics fall back to parent group rules automatically.'],
  threadOnlyTitle: ['只看子区自己的规则', 'Use topic rules only'],
  threadOnlyDesc: ['适合不同子区角色完全不同的场景。', 'Ignore parent group rules inside topics.'],
  advancedTitle: ['进阶设置（进度显示、并发与超时）', 'Advanced (progress, concurrency & timeout)'],
  progressTitle: ['思考时怎么显示进度？', 'How to show progress while thinking?'],
  progAutoTitle: ['优先展示进度卡片', 'Progress card (recommended)'],
  progAutoDesc: ['步骤清晰直观；遇到拦截时自动退回「正在输入」。', 'Falls back to typing indicator automatically if blocked.'],
  progTypingTitle: ['仅显示「正在输入」', 'Typing indicator only'],
  progTypingDesc: ['界面更简洁，适合轻聊场景。', 'Cleaner for casual chats.'],
  progOffTitle: ['不显示进度', 'Off'],
  progOffDesc: ['直接等待最终回复发送。', 'Wait silently for the final reply.'],
  concurrentLabel: ['同时处理几个会话', 'Parallel conversations'],
  concurrentHint: ['不同群聊/私聊可同时回复（1–8），同一会话内仍按顺序执行。', 'Different chats run in parallel (1–8); each chat runs one task at a time.'],
  timeoutLabel: ['单次回复最长等待', 'Reply timeout'],
  sec: ['秒', 'Seconds'], min: ['分钟', 'Minutes'], hr: ['小时', 'Hours'], day: ['天', 'Days'], unlimited: ['不限时', 'Unlimited'],
  saveRules: ['保存规则', 'Save rules'],
  saving: ['正在保存…', 'Saving…'],
  resetRules: ['撤销修改', 'Reset'],
  saved: ['已保存！从下一条消息起生效。', 'Saved! Applies to the next message.'],
  saveFailed: ['保存失败，请检查输入或稍后重试。', 'Save failed. Check inputs and retry.'],
  noBotTitle: ['还没有连接任何 Octo 机器人', 'No Octo bot connected yet'],
  noBotDesc: ['点击上方「添加账号」，验证 Bot 令牌后就能在这里配置规则。', 'Click Add account above to verify your bot token and unlock rules.'],
  // Server settings
  serverSummary: ['高级：自建 Octo 服务端地址（官方用户无需修改）', 'Advanced: Self-hosted Octo server endpoint'],
  serverCurrent: ['当前使用', 'Current'],
  serverHint: ['默认连接官方 Octo。如果你部署了私有版 Octo，可在这里填写 HTTPS API 地址。', 'Uses official Octo by default. Enter an HTTPS API URL for self-hosted deployments.'],
  serverSave: ['保存服务地址', 'Save endpoint'],
  serverPending: ['地址已保存，重启 DSH Web 后生效。', 'Saved. Restart DSH Web to activate.'],
  serverSaved: ['服务地址已保存。', 'Server endpoint saved.'],
  online: ['在线', 'Online'],
  offline: ['未在线', 'Offline'],
  refresh: ['刷新', 'Refresh'],
  recentTitle: ['最近活跃会话', 'Recent conversations'],
  recentSub: ['点击即可直接打开对应对话继续协作。', 'Click any conversation to jump straight into it.'],
  recentEmpty: ['还没有 Octo 会话，给机器人发一条消息后会显示在这里。', 'No conversations yet. Send your bot a message to see it here.'],
  openChat: ['打开对话', 'Open'],
  dm: ['私聊', 'DM'],
  group: ['群聊', 'Group'],
  topic: ['子区', 'Topic'],
  cmdTitle: ['聊天快捷命令速查（点击复制）', 'Chat slash commands (click to copy)'],
  cmdCopied: ['已复制命令：{cmd}', 'Copied: {cmd}'],
}

const SLASH_CHEATSHEET = Object.freeze([
  ['/help', '查看可用命令帮助', 'Show available commands'],
  ['/status', '查看机器人状态、模型与队列', 'Show bot health, model & queue'],
  ['/new', '开启全新对话（保留历史）', 'Start a fresh session'],
  ['/stop', '立即停止当前正在处理的任务', 'Stop the running task'],
  ['/compact', '压缩当前对话上下文', 'Compact conversation context'],
  ['/rules', '查看当前群/子区生效的规则', 'Show active channel rules'],
  ['/tools', '查看当前权限下可用的工具数', 'List available tool access'],
  ['/model', '查看或临时切换当前频道模型', 'View or switch channel model'],
])

const TIMEOUT_UNITS = { seconds: 1000, minutes: 60_000, hours: 3_600_000, days: 86_400_000 }

function initRuleDraft(config) {
  const ms = config?.timeoutMs
  const timeoutUnit = ms === 'unlimited' ? 'unlimited'
    : (ms > 600_000 && ['days', 'hours', 'minutes'].find(u => ms % TIMEOUT_UNITS[u] === 0)) || 'seconds'
  return {
    channelPolicy: config?.channelPolicy ?? 'joined',
    mentionPolicy: config?.mentionPolicy ?? 'required',
    threadRuleMode: config?.threadRuleMode ?? 'inherit-group',
    progress: config?.progress ?? 'auto',
    allowedGroupIds: (config?.allowedGroupIds ?? []).join('\n'),
    allowedThreadIds: (config?.allowedThreadIds ?? []).join('\n'),
    maxConcurrentTurns: config?.maxConcurrentTurns ?? 4,
    timeoutUnit,
    timeout: timeoutUnit === 'unlimited' ? '' : (Number(ms) || 60_000) / TIMEOUT_UNITS[timeoutUnit],
  }
}

export function createStudioView(React, primitives, deps = {}) {
  const { createElement: h, useEffect, useState } = React
  const { Button, Input } = primitives
  const { status, label } = deps

  const AccountView = createAccountView(React, primitives, {
    request: deps.request,
    status: status ?? ((key, lang) => h('span', { className: 'dsho-pill' }, key)),
    label: label ?? (key => key),
  })
  const ProactiveView = createProactiveView(React, primitives)
  const OpsView = createOpsView(React, primitives)
  const EcoView = createEcoView(React, primitives)
  const OverridesView = createOverridesView(React, primitives)

  function QuickRulesEditor({ account, request, publish, refresh, lang }) {
    const tr = makeTr(dict, lang)
    const config = account.config
    const app = config.botKind === 'app'
    const [draft, setDraft] = useState(() => initRuleDraft(config))
    const [dirty, setDirty] = useState(false)
    const [saving, setSaving] = useState(false)
    const [notice, setNotice] = useState(null)

    useEffect(() => {
      if (!dirty) setDraft(initRuleDraft(config))
    }, [account.id, account.revision, dirty])

    const patch = next => { setDraft(prev => ({ ...prev, ...next })); setDirty(true); setNotice(null) }
    const unlimited = draft.timeoutUnit === 'unlimited'
    const mult = TIMEOUT_UNITS[draft.timeoutUnit] || 1000

    const save = async e => {
      e.preventDefault()
      let timeoutMs = 'unlimited'
      if (!unlimited) {
        const dur = Number(draft.timeout)
        timeoutMs = dur === config.timeoutMs / mult ? config.timeoutMs : Math.round(dur * mult)
        if (!Number.isFinite(dur) || dur < 1000 / mult || !Number.isSafeInteger(timeoutMs)) {
          return setNotice({ error: true, text: tr('saveFailed') })
        }
      }
      setSaving(true); setNotice(null)
      try {
        const settings = {
          progress: draft.progress,
          timeoutMs,
          maxConcurrentTurns: Number(draft.maxConcurrentTurns) || 4,
          ...(!app ? {
            channelPolicy: draft.channelPolicy,
            mentionPolicy: draft.mentionPolicy,
            threadRuleMode: draft.threadRuleMode,
            allowedGroupIds: draft.channelPolicy === 'joined' ? [] : [...new Set(draft.allowedGroupIds.split('\n').map(x => x.trim()).filter(Boolean))],
            allowedThreadIds: draft.channelPolicy === 'joined' ? [] : [...new Set(draft.allowedThreadIds.split('\n').map(x => x.trim()).filter(Boolean))],
          } : {}),
        }
        const next = await request(`/accounts/${account.id}/settings`, {
          method: 'PUT',
          headers: JSON_HEADERS,
          body: JSON.stringify({ settings, revision: account.revision }),
        })
        setDirty(false)
        if (next?.overview) publish?.(next.overview)
        else refresh?.()
        setNotice({ error: false, text: tr('saved') })
      } catch (err) {
        setNotice({ error: true, text: `${tr('saveFailed')}${err?.message ? ` (${err.message})` : ''}` })
        if (err?.message === 'settings_changed') refresh?.()
      } finally {
        setSaving(false)
      }
    }

    return h('form', { className: 'dsho-card dsho-panel', onSubmit: save, 'aria-label': tr('rulesTitle') },
      SectionHeader(React, { title: tr('rulesTitle'), subtitle: tr('rulesSub') }),
      app && h('p', { className: 'dsho-muted' }, tr('appScope')),
      !app && h('div', { className: 'dsho-panel' },
        h('strong', { style: { fontSize: 13 } }, tr('whoCanUse')),
        ChoiceCards(React, {
          name: tr('whoCanUse'),
          value: draft.channelPolicy,
          onChange: v => patch({ channelPolicy: v }),
          options: [
            { value: 'joined', title: tr('routeJoinedTitle'), desc: tr('routeJoinedDesc') },
            { value: 'allowlist', title: tr('routeListTitle'), desc: tr('routeListDesc') },
          ],
        }),
        draft.channelPolicy === 'allowlist' && h('div', { className: 'dsho-grid' },
          h('div', { className: 'dsho-field' },
            h('label', null, tr('allowedGroups')),
            h('textarea', { rows: 2, value: draft.allowedGroupIds, onChange: e => patch({ allowedGroupIds: e.target.value }) })),
          h('div', { className: 'dsho-field' },
            h('label', null, tr('allowedThreads')),
            h('textarea', { rows: 2, value: draft.allowedThreadIds, onChange: e => patch({ allowedThreadIds: e.target.value }) })))),
      !app && h('div', { className: 'dsho-panel' },
        h('strong', { style: { fontSize: 13 } }, tr('whenReply')),
        ChoiceCards(React, {
          name: tr('whenReply'),
          value: draft.mentionPolicy,
          onChange: v => patch({ mentionPolicy: v }),
          options: [
            { value: 'required', title: tr('mentionReqTitle'), desc: tr('mentionReqDesc') },
            { value: 'octo', title: tr('mentionOctoTitle'), desc: tr('mentionOctoDesc'), disabled: config.transport !== 'websocket' },
          ],
        })),
      !app && h('div', { className: 'dsho-panel' },
        h('strong', { style: { fontSize: 13 } }, tr('threadModeTitle')),
        ChoiceCards(React, {
          name: tr('threadModeTitle'),
          value: draft.threadRuleMode,
          onChange: v => patch({ threadRuleMode: v }),
          options: [
            { value: 'inherit-group', title: tr('threadInheritTitle'), desc: tr('threadInheritDesc') },
            { value: 'thread-only', title: tr('threadOnlyTitle'), desc: tr('threadOnlyDesc') },
          ],
        })),
      h('details', { className: 'dsho-advanced' },
        h('summary', null, tr('advancedTitle')),
        h('div', { className: 'dsho-panel', style: { marginTop: 10 } },
          h('strong', { style: { fontSize: 13 } }, tr('progressTitle')),
          ChoiceCards(React, {
            name: tr('progressTitle'),
            value: draft.progress,
            onChange: v => patch({ progress: v }),
            options: [
              { value: 'auto', title: tr('progAutoTitle'), desc: tr('progAutoDesc') },
              { value: 'typing', title: tr('progTypingTitle'), desc: tr('progTypingDesc') },
              { value: 'off', title: tr('progOffTitle'), desc: tr('progOffDesc') },
            ],
          }),
          h('div', { className: 'dsho-grid' },
            h('div', { className: 'dsho-field' },
              h('label', null, tr('concurrentLabel')),
              h('select', { value: draft.maxConcurrentTurns, onChange: e => patch({ maxConcurrentTurns: Number(e.target.value) }) },
                ...Array.from({ length: 8 }, (_, i) => h('option', { key: i + 1, value: i + 1 }, String(i + 1)))),
              h('p', { className: 'dsho-muted' }, tr('concurrentHint'))),
            h('div', { className: 'dsho-field' },
              h('label', null, tr('timeoutLabel')),
              h('div', { style: { display: 'flex', gap: 8 } },
                !unlimited && h(Input, { type: 'number', min: 1000 / mult, step: 'any', value: draft.timeout, onChange: e => patch({ timeout: e.target.value }) }),
                h('select', { value: draft.timeoutUnit, onChange: e => patch({ timeoutUnit: e.target.value }) },
                  h('option', { value: 'seconds' }, tr('sec')),
                  h('option', { value: 'minutes' }, tr('min')),
                  h('option', { value: 'hours' }, tr('hr')),
                  h('option', { value: 'days' }, tr('day')),
                  h('option', { value: 'unlimited' }, tr('unlimited')))))))),
      Notice(React, notice),
      h('div', { className: 'dsho-account-buttons' },
        h(Button, { type: 'submit', variant: 'primary', size: 'sm', disabled: saving || !dirty }, tr(saving ? 'saving' : 'saveRules')),
        h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: saving || !dirty, onClick: () => { setDraft(initRuleDraft(config)); setDirty(false); setNotice(null) } }, tr('resetRules'))))
  }

  function ServerEndpointCard({ data, request, publish, lang }) {
    const tr = makeTr(dict, lang)
    const [endpoint, setEndpoint] = useState(data.server?.pending ?? '')
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState(null)
    useEffect(() => { setEndpoint(data.server?.pending ?? '') }, [data.server?.pending])
    if (!data.server) return null
    const save = async e => {
      e.preventDefault()
      setBusy(true); setNotice(null)
      try {
        const next = await request('/server', {
          method: 'PUT',
          headers: JSON_HEADERS,
          body: JSON.stringify({ endpoint: endpoint.trim(), revision: data.accountRevision }),
        })
        publish?.(next)
        setNotice({ error: false, text: tr(next.server.pending === next.server.current ? 'serverSaved' : 'serverPending') })
      } catch (err) {
        setNotice({ error: true, text: err?.message || tr('saveFailed') })
      } finally { setBusy(false) }
    }
    return h('details', { className: 'dsho-card' },
      h('summary', { style: { cursor: 'pointer', fontWeight: 560, fontSize: 13 } }, tr('serverSummary')),
      h('form', { className: 'dsho-panel', style: { marginTop: 12 }, onSubmit: save },
        h('p', { className: 'dsho-muted' }, tr('serverHint')),
        data.server.current && h('p', { className: 'dsho-muted' }, `${tr('serverCurrent')}：${data.server.current}`),
        h(Input, { type: 'url', required: true, value: endpoint, placeholder: data.server.default, onChange: e => setEndpoint(e.target.value) }),
        h('div', { className: 'dsho-account-buttons' },
          h(Button, { type: 'submit', variant: 'outline', size: 'sm', disabled: busy || !data.canManage }, tr('serverSave'))),
        Notice(React, notice)))
  }

  return function StudioView({ data = {}, lang = 'zh', request, publish, refresh, openChannels, openSession, initialTab = 'overview', onTabChange }) {
    const tr = makeTr(dict, lang)
    const [tab, setTabState] = useState(initialTab)
    const [selectedId, setSelectedId] = useState('')
    const [ecoStatus, setEcoStatus] = useState(null)
    const [accountOptions, setAccountOptions] = useState(null)
    const [checklistOpen, setChecklistOpen] = useState(false)
    const [cmdNotice, setCmdNotice] = useState(null)

    const setTab = next => { setTabState(next); onTabChange?.(next) }
    const accounts = data.accounts ?? []
    const current = accounts.find(a => a.id === selectedId) ?? accounts[0]

    useEffect(() => {
      let stopped = false
      request?.('/eco/cli-status', { headers: HEADERS })
        .then(res => { if (!stopped && res && typeof res === 'object') setEcoStatus(res) })
        .catch(() => {})
      request?.('/account-options', { headers: HEADERS })
        .then(res => { if (!stopped && res && typeof res === 'object') setAccountOptions(res) })
        .catch(() => {})
      return () => { stopped = true }
    }, [])

    const onlineCount = accounts.filter(a => a.enabled && a.status === 'online').length
    const totalTurns = accounts.reduce((sum, a) => sum + Number(a.metrics?.turnsTotal ?? 0), 0)
    const activeTurns = accounts.reduce((sum, a) => sum + Number(a.metrics?.activeTurns ?? 0), 0)
    const reviewCount = accounts.reduce((sum, a) => sum + Number(a.metrics?.reviewCount ?? 0), 0)
    const ttftValues = accounts.map(a => a.metrics?.avgTtftMs).filter(v => Number.isFinite(v))
    const avgTtft = ttftValues.length ? Math.round(ttftValues.reduce((s, v) => s + v, 0) / ttftValues.length) : null

    const step1Done = accounts.length > 0
    const step2Done = accounts.some(a => Boolean(a.config))
    const step3Done = ecoStatus?.available === true
    const allDone = step1Done && step2Done && step3Done

    const tabs = ['overview', 'bots', 'proactive', 'eco', 'ops']
    const fmt = (tpl, vars) => Object.entries(vars).reduce((s, [k, v]) => s.replace(`{${k}}`, String(v)), tpl)

    const botSelector = accounts.length > 1 && h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
      h('span', { className: 'dsho-muted' }, tr('botPicker')),
      h('select', {
        value: current?.id ?? '',
        onChange: e => setSelectedId(e.target.value),
        style: { minHeight: 30, borderRadius: 8, border: '1px solid var(--dsho-edge)', background: 'var(--dsho-surface)', color: 'inherit', padding: '2px 8px' },
      }, ...accounts.map(a => h('option', { key: a.id, value: a.id }, a.label || a.id))))

    return h('div', { className: 'dsho-studio', 'data-octo-studio': true },
      h('style', null, UI_KIT_STYLES),
      h('div', { className: 'dsho-studio-inner' },
        h('header', { className: 'dsho-studio-hero' },
          h('div', { className: 'dsho-studio-brand' },
            h('span', { className: 'dsho-studio-logo', 'aria-hidden': true }, 'O'),
            h('div', null,
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                h('h1', null, tr('title')),
                h('span', { className: 'dsho-pill ' + (onlineCount > 0 ? 'dsho-pill-good' : 'dsho-pill-warn') },
                  onlineCount > 0 ? `${onlineCount} ${tr('online')}` : tr('offline'))),
              h('p', null, tr('subtitle')))),
          h('div', { className: 'dsho-studio-hero-actions' },
            botSelector,
            refresh && h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: () => refresh() }, tr('refresh')),
            openChannels && h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: openChannels }, tr('openChannels')))),

        h('nav', { className: 'dsho-studio-nav', role: 'tablist', 'aria-label': tr('navLabel') },
          ...tabs.map(id => h('button', {
            key: id,
            type: 'button',
            role: 'tab',
            'aria-selected': tab === id,
            onClick: () => setTab(id),
          }, tr('tab_' + id)))),

        tab === 'overview' && h('div', { className: 'dsho-panel', style: { gap: 18 } },
          h('div', { className: 'dsho-kpi-grid' },
            StatCard(React, {
              label: tr('kpiBots'),
              value: `${onlineCount} / ${accounts.length}`,
              sub: fmt(tr('kpiBotsSub'), { total: accounts.length }),
              tone: onlineCount > 0 ? 'good' : 'warn',
              onClick: () => setTab('bots'),
            }),
            StatCard(React, {
              label: tr('kpiTurns'),
              value: String(totalTurns),
              sub: avgTtft != null ? fmt(tr('kpiSpeed'), { ms: avgTtft }) : tr('kpiNoSpeed'),
            }),
            StatCard(React, {
              label: tr('kpiActive'),
              value: String(activeTurns),
              sub: tr('kpiActiveSub'),
            }),
            StatCard(React, {
              label: tr('kpiAttention'),
              value: String(reviewCount),
              sub: reviewCount > 0 ? tr('kpiAttentionSub') : tr('kpiAttentionOk'),
              tone: reviewCount > 0 ? 'warn' : 'good',
              onClick: () => setTab('ops'),
            })),

          allDone && !checklistOpen
            ? h('div', { className: 'dsho-tip-box' },
              h('strong', null, '✓ ' + tr('allReadyTitle')),
              h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => setChecklistOpen(true) }, tr('showSteps')))
            : h('section', { className: 'dsho-card dsho-panel' },
              SectionHeader(React, {
                title: tr('guideTitle'),
                subtitle: tr('guideSub'),
                action: allDone && h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => setChecklistOpen(false) }, tr('hideSteps')),
              }),
              h('div', { className: 'dsho-step-list' },
                StepItem(React, {
                  index: 1, done: step1Done, title: tr('step1Title'),
                  desc: step1Done ? fmt(tr('step1Done'), { n: accounts.length }) : tr('step1Desc'),
                  action: !step1Done && h(Button, { type: 'button', size: 'sm', variant: 'primary', onClick: () => setTab('bots') }, tr('step1Btn')),
                }),
                StepItem(React, {
                  index: 2, done: step2Done, title: tr('step2Title'),
                  desc: step2Done ? tr('step2Done') : tr('step2Desc'),
                  action: step1Done && h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => setTab('bots') }, tr('step2Btn')),
                }),
                StepItem(React, {
                  index: 3, done: step3Done, title: tr('step3Title'),
                  desc: step3Done ? fmt(tr('step3Done'), { ver: ecoStatus?.version ? ` (v${ecoStatus.version})` : '' }) : tr('step3Desc'),
                  action: !step3Done && h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => setTab('eco') }, tr('step3Btn')),
                }))),

          h('div', { className: 'dsho-tip-box' },
            h('span', null, tr('tipText')),
            h('div', { className: 'dsho-quick-actions' },
              h(Button, { type: 'button', size: 'sm', variant: 'primary', onClick: () => setTab('bots') }, tr('qAddBot')),
              h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => setTab('proactive') }, tr('qPush')),
              h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => setTab('eco') }, tr('qEco')),
              h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => setTab('ops') }, tr('qDoctor')))),

          h('section', { className: 'dsho-card dsho-panel' },
            SectionHeader(React, { title: tr('recentTitle'), subtitle: tr('recentSub') }),
            (data.conversations ?? []).length === 0
              ? h('p', { className: 'dsho-muted' }, tr('recentEmpty'))
              : h('ul', { className: 'dsho-account-items' }, ...(data.conversations ?? []).slice(0, 6).map(conv => {
                  const typeLbl = Number(conv.type) === 1 ? tr('dm') : Number(conv.type) === 5 ? tr('topic') : tr('group')
                  const title = conv.name || conv.groupName || conv.address || conv.id
                  return h('li', { key: conv.id, className: 'dsho-override-card' },
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: '1 1 200px' } },
                      h('span', { className: 'dsho-pill' }, typeLbl),
                      h('strong', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, title),
                      conv.state && h('span', { className: 'dsho-pill' }, conv.state)),
                    openSession && h(Button, {
                      type: 'button',
                      size: 'sm',
                      variant: 'outline',
                      onClick: () => openSession(conv.id),
                    }, tr('openChat')))
                }))),

          h('details', { className: 'dsho-card' },
            h('summary', { style: { cursor: 'pointer', fontWeight: 600, fontSize: 13 } }, tr('cmdTitle')),
            h('div', { className: 'dsho-cap-grid', style: { marginTop: 12 } }, ...SLASH_CHEATSHEET.map(([cmd, zh, en]) =>
              h('button', {
                key: cmd,
                type: 'button',
                className: 'dsho-picker-item',
                onClick: async () => {
                  try { await navigator.clipboard?.writeText(cmd) } catch {}
                  setCmdNotice({ error: false, text: tr('cmdCopied').replace('{cmd}', cmd) })
                },
              },
              h('strong', null, cmd),
              h('span', null, lang === 'zh' ? zh : en)))),
            cmdNotice && h('div', { style: { marginTop: 8 } }, Notice(React, cmdNotice)))),

        tab === 'bots' && h('div', { className: 'dsho-panel', style: { gap: 16 } },
          h(AccountView, { data, lang, publish, refresh, current, choose: setSelectedId }),
          current?.config
            ? h(React.Fragment, null,
              h(QuickRulesEditor, { account: current, request, publish, refresh, lang }),
              h('div', { className: 'dsho-card' },
                h(OverridesView, { accountId: current.id, options: accountOptions, request, lang, disabled: !data.canManage })))
            : h('div', { className: 'dsho-empty' }, h('strong', null, tr('noBotTitle')), h('p', { className: 'dsho-muted' }, tr('noBotDesc')))),

        tab === 'proactive' && h(ProactiveView, {
          accountId: current?.id,
          conversations: data.conversations ?? [],
          request,
          lang,
          disabled: !data.canManage,
        }),

        tab === 'eco' && h(EcoView, {
          request,
          account: current,
          accounts,
          lang,
          onStatus: setEcoStatus,
        }),

        tab === 'ops' && h('div', { className: 'dsho-panel', style: { gap: 16 } },
          h(OpsView, { account: current, request, lang, disabled: !data.canManage }),
          h(ServerEndpointCard, { data, request, publish, lang }))))
  }
}
