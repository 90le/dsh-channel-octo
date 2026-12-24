import { createHash, randomUUID } from 'node:crypto'
import { decimalId } from './octo-primitives.js'
import { OctoError, isWafBlocked } from './api-errors.js'
import { ProgressTimeline } from './progress-timeline.js'
import { safeProgressText, progressToolName } from './progress-events.js'

const labels = {
  queued: '已收到，等待 DSH 开始处理',
  running: 'DSH 正在处理',
  background: '等待子任务完成',
  responding: '正在生成回复',
  delivering: '正在发送回复与交付文件',
  tool: '正在执行工具',
  question: '等待你的回答',
  approval: '等待你批准这次操作',
  completed: '回复已发送',
  stopped: '回复发送待确认',
  error: '本次回复未完成',
}

const stages = ['queued', 'running', 'responding', 'delivering', 'background']
const outcomes = ['completed', 'stopped', 'error']
const wireStates = { queued: 'reasoning', running: 'reasoning', background: 'reasoning', responding: 'answering', delivering: 'answering', tool: 'reasoning', question: 'reasoning', approval: 'reasoning' }
const templateStates = ['reasoning', 'answering', ...outcomes]
const initialDelay = 450
const editInterval = 800
const refreshInterval = 5_000
const typingInterval = 4000
const terminalWaitBudget = 6000

export function cardMode(profile) {
  const config = profile?.config
  if (![true, 1].includes(profile?.enabled) || config?.card_enabled !== true) return undefined
  // Prefer nested local disclosures when the server advertises every element.
  // Column is structurally covered by ColumnSet; the official profile does not list it separately.
  // Registry-only installations retain their official template and local toggles.
  if (config.display_enabled === true && profile.card_version === '1.5'
    && profile.profiles?.includes('octo/v1') && profile.actions?.includes('Action.ToggleVisibility')
    && ['TextBlock', 'Container', 'ColumnSet', 'Image'].every(type => profile.elements?.includes(type))) return 'compact'
  const ref = config.reasoning_template_ref
  const templates = profile.templating?.templates
  if (config.reasoning_enabled === true && ref?.id === 'ai.reasoning-process'
    && typeof ref.version === 'string' && /^(0\.[1-3]\.0|0\.4\.[01])$/.test(ref.version)
    && profile.templating?.supported === true && Array.isArray(templates)
    && templates.some(item => item?.id === ref.id && item.version === ref.version && Array.isArray(item.views)
      && templateStates.every(state => item.views.some(view => Array.isArray(view?.states) && view.states.includes(state))))) {
    return { id: ref.id, version: ref.version }
  }
  if (config.display_enabled === true && profile.card_version === '1.5'
    && Array.isArray(profile.profiles) && profile.profiles.includes('octo/v1')) return 'display'
}

const toolLabels = new Map([
  ['web_fetch', '读取网页'], ['web_search', '搜索网页'], ['pwsh', '运行工作区命令'],
  ['shell', '运行工作区命令'], ['bash', '运行工作区命令'], ['exec', '运行工作区命令'],
  ['read', '读取文件'], ['write', '写入文件'], ['edit', '修改文件'],
  ['apply_patch', '修改文件'], ['present', '准备交付文件'], ['run_code', '执行工具程序'],
  ['read_file', '读取文件'], ['write_file', '写入文件'], ['exec_command', '运行工作区命令'],
  ['ask_user_question', '向你提问'], ['octo_inspect', '检查频道状态'], ['octo_members', '查询群成员'],
  ['octo_groups_list', '读取当前群信息'], ['octo_groups_create', '创建群聊'],
  ['octo_members_add', '添加群成员'], ['octo_members_remove', '移除群成员'], ['octo_group_edit', '更新群信息'],
  ['octo_space_members_search', '搜索空间成员'], ['octo_targets_resolve', '识别群与子区'],
  ['octo_rules_read', '读取群规则'], ['octo_rules_edit', '更新群规则'],
  ['octo_threads_list', '查询子区'], ['octo_threads_create', '创建子区'],
  ['octo_thread_read', '读取子区信息'], ['octo_thread_members', '查询子区成员'],
  ['octo_thread_rules_read', '读取子区规则'], ['octo_thread_rules_edit', '更新子区规则'],
  ['octo_thread_join', '加入子区'], ['octo_thread_leave', '退出子区'],
  ['octo_thread_archive', '归档子区'], ['octo_thread_delete', '删除子区'],
  ['octo_messages_read', '读取消息'], ['octo_messages_recent', '读取近期消息'],
  ['octo_messages_search', '搜索消息'], ['octo_messages_search_files', '搜索文件'],
  ['octo_messages_search_media', '搜索图片与视频'], ['octo_messages_search_all', '搜索消息和文件'],
  ['octo_messages_search_around', '读取消息前后文'], ['octo_messages_notify', '发送频道消息'],
  ['octo_messages_search_authorized', '检索已授权频道消息'], ['octo_messages_search_authorized_files', '检索已授权频道文件'],
  ['octo_messages_search_authorized_groups', '整理已授权群摘要'],
  ['octo_messages_resolve_targets', '确认目标群与子区'], ['octo_messages_resolve_people', '查找指定联系人'],
  ['octo_messages_send_target', '向指定会话发送消息'],
  ['octo_messages_send_target_file', '向指定会话交付文件'], ['octo_messages_send_target_card', '向指定会话发送展示卡'],
  ['octo_messages_user_info', '查询会话成员身份'], ['octo_messages_users_batch', '查询会话成员名称'],
  ['octo_webhooks_list', '查询频道 Webhook'], ['octo_webhooks_deliveries', '核对 Webhook 投递'],
  ['octo_webhooks_update', '更新频道 Webhook'], ['octo_webhooks_delete', '移除频道 Webhook'],
  ['octo_webhooks_test', '发送 Webhook 测试'], ['octo_messages_clear_card_revisions', '清理展示卡修订历史'],
  ['octo_messages_edit', '编辑消息'], ['octo_messages_mark_read', '标记已读'],
  ['octo_messages_edit_richtext', '编辑图文消息'], ['octo_messages_edit_display_card', '编辑展示卡片'],
  ['octo_messages_send_richtext', '发送图文消息'],
  ['octo_group_mention_preference', '更新群提及偏好'],
  ['octo_groups_info_joined', '读取已加入群信息'],
  ['octo_groups_members_joined', '查询已加入群成员'],
  ['octo_registry_cards_discover', '查询注册卡片'],
  ['octo_registry_card_send', '发送注册卡片'],
  ['octo_registry_card_edit', '编辑注册卡片'],
  ['octo_obo_send', '代用户发送消息'],
  ['octo_voice_transcribe', '转写语音'], ['octo_voice_context_read', '读取语音词汇'],
  ['octo_voice_context_update', '更新语音词汇'], ['octo_voice_context_delete', '清除语音词汇'],
  ['octo_display_card', '发送展示卡片'],
  ['octo_form', '等待填写表单'],
  ['octo_form_publish', '发布稍后填写的表单'],
  ['octo_form_manage', '管理已发布表单'],
  ['plan_enter', '进入规划模式'], ['enter_plan_mode', '进入规划模式'], ['exit_plan_mode', '提交规划审批'],
  ['goal_start', '推进目标任务'], ['goal_status', '查询目标进度'],
  ['schedule_create', '创建定时任务'], ['schedule_list', '查询定时任务'], ['schedule_edit', '更新定时任务'],
  ['subagent_spawn', '协作子智能体'], ['subagent_fork', '派生子智能体'], ['subagent_wait', '等待子智能体'],
  ['spawn_subagent', '协作子智能体'],
  ['session_query', '检索会话上下文'], ['session_control', '管理会话状态'],
  ['worktree_create', '创建代码工作树'], ['worktree_remove', '移除代码工作树'],
  ['read_aloud', '语音播报'], ['compact', '压缩会话上下文'],
])
const action = (tool, detail, status = 'active') => ({
  tool, detail, statusGlyph: status === 'done' ? '✓' : status === 'failed' ? '!' : '●',
  statusTone: status === 'done' ? 'Good' : status === 'failed' ? 'Attention' : 'Accent',
})

function duration(seconds) {
  const days = Math.floor(seconds / 86400), hours = Math.floor(seconds / 3600) % 24
  const minutes = Math.floor(seconds / 60) % 60, rest = seconds % 60
  return days ? `${days} 天 ${hours} 小时` : hours ? `${hours} 小时 ${minutes} 分`
    : minutes ? `${minutes} 分 ${rest} 秒` : `${rest} 秒`
}

const text = (value, extra = {}) => ({ type: 'TextBlock', text: value, size: 'Default', wrap: true, spacing: 'Small', ...extra })
const column = (width, items) => ({ type: 'Column', width, spacing: 'Small', verticalContentAlignment: 'Center', items })
const visibility = (elementId, isVisible) => ({ elementId, isVisible })
const disclosureTargets = (id, expanded) => [
  visibility(id + '_details', expanded), visibility(id + '_open', !expanded), visibility(id + '_close', expanded),
]

function chevrons(id, label, targets, double = false, initiallyExpanded = false) {
  return [false, true].map(expanded => {
    const title = (expanded ? '收起' : '展开') + label
    // Octo's server only accepts these exact official icon bytes; visually
    // equivalent SVGs (including a custom double-chevron) reject the whole card.
    const path = expanded ? 'm18 15l-6-6l-6 6' : 'm6 9l6 6l6-6'
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24"><path fill="none" stroke="#a1a6ab" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="${path}"/></svg>`
    const icon = {
      type: 'Image', url: 'data:image/svg+xml,' + encodeURIComponent(svg),
      altText: title, size: 'Small', width: '14px', height: double ? '8px' : '14px', spacing: 'None'
    }
    return {
      ...(double ? { type: 'Container', spacing: 'None', items: [{ ...icon }, { ...icon }] } : icon),
      id: id + (expanded ? '_close' : '_open'), isVisible: expanded === initiallyExpanded,
      selectAction: { type: 'Action.ToggleVisibility', title, targetElements: targets(!expanded) }
    }
  })
}

function compactBody(status, summary, tone, phases, stats, note, expansion) {
  const outerExpanded = expansion !== 'collapsed', childrenExpanded = expansion === 'all'
  // Semantic group IDs remain stable when the recent tools window or phase order changes.
  const groups = phases.map(group => ({
    ...group,
    id: group.id ?? 'dsh_progress_' + (group.thought === '工具执行' ? 'tools' : group.thought === '文件交付' ? 'files' : 'session')
  }))
  const outer = 'dsh_progress', all = 'dsh_progress_all'
  const allTargets = expanded => [
    ...[outer, ...groups.map(group => group.id)].flatMap(id => disclosureTargets(id, expanded)),
    visibility(all + '_open', !expanded), visibility(all + '_close', expanded),
  ]
  return [{
    type: 'Container', style: 'emphasis', bleed: true, spacing: 'None', items: [
      {
        type: 'ColumnSet', spacing: 'None', columns: [
          column('auto', [text('回复进度', { weight: 'Bolder', size: 'Medium', spacing: 'None' })]),
          // Only these three outer targets change: child visibility survives an outer close/open in this frame.
          column('auto', chevrons(outer, '详情', expanded => disclosureTargets(outer, expanded), false, outerExpanded)),
          column('stretch', []),
          column('auto', chevrons(all, '全部详情', allTargets, true, childrenExpanded)),
        ]
      },
      text(status, { color: tone, spacing: 'None' }),
      text(summary, { isSubtle: true, size: 'Small' }),
      {
        type: 'Container', id: outer + '_details', isVisible: outerExpanded, separator: true, spacing: 'Small', items: [

          ...groups.map(group => ({
            type: 'Container', spacing: 'Medium', items: [
              {
                type: 'ColumnSet', spacing: 'None', columns: [
                  column('stretch', [text(group.thought, { spacing: 'None', weight: group.kind === 'note' ? 'Default' : 'Bolder', size: group.kind === 'note' ? 'Small' : 'Default', isSubtle: group.kind === 'note' })]),
                  ...(group.status ? [column('auto', [text(group.status, { color: group.tone ?? 'Default', isSubtle: true, spacing: 'None', size: 'Small' })])] : []),
                  column('auto', chevrons(group.id, group.thought, expanded => disclosureTargets(group.id, expanded), false, childrenExpanded)),
                ]
              },
              ...(group.summary ? [text(group.summary, { isSubtle: true })] : []),
              {
                type: 'Container', id: group.id + '_details', isVisible: childrenExpanded, spacing: 'Small', items: [
                  ...group.actions.map((item, index) => ({
                    type: 'ColumnSet', spacing: index === 0 ? 'None' : 'Small', columns: [
                      column('16px', []),
                      column('stretch', [text(item.detail, { isSubtle: true, size: 'Small', spacing: 'None' })]),
                    ]
                  })),
                ]
              },
            ]
          })),
          ...(note ? [text(note, { isSubtle: true })] : []),
        ]
      },
    ]
  }]
}

function frame(mode, reasoningId, phase, seconds, stats, detail, interrupted, expansion = 'collapsed') {
  const terminal = outcomes.includes(phase)
  expansion = terminal || !['list', 'all'].includes(expansion) ? 'collapsed' : expansion
  const actual = !terminal && stats.approval ? 'approval' : !terminal && stats.waiting ? 'question'
    : !terminal && phase !== 'delivering' && stats.active > 0 ? 'tool' : phase
  const label = interrupted ? '任务已停止' : labels[actual]
  const state = wireStates[actual] ?? actual
  const elapsed = '已用时 ' + duration(seconds)
  const summary = [elapsed, stats.calls && stats.calls + ' 次工具', stats.files && '已发 ' + stats.files + ' 个文件'].filter(Boolean).join(' · ')
  const view = stats.timeline.view(terminal, interrupted, safeProgressText)
  const note = [view.notice, phase !== 'completed' && safeProgressText(detail, 160)].filter(Boolean).join(' · ')
  const phases = view.groups
  if (stats.files) phases.push({ id: 'dsh_progress_files', thought: '文件交付', status: '已完成', actions: [action('Octo 附件', '已发送 ' + stats.files + ' 个文件', 'done')] })
  if (!phases.length) phases.push({ id: 'dsh_progress_session', thought: '处理状态', actions: [action('DSH', label)] })
  const tone = state === 'error' ? 'Attention' : state === 'completed' ? 'Good' : state === 'stopped' ? 'Warning' : 'Accent'
  const current = actual === 'tool' && [...stats.recent.values()].reverse().find(row => row.status === 'active')
  const status = current ? '正在' + current.label : label
  if (mode === 'compact' || mode === 'display') {
    const body = mode === 'compact' ? compactBody(status, summary, tone, phases, stats, note, expansion) : [
      text('回复进度', { weight: 'Bolder' }), text(status, { color: tone }), text(summary, { isSubtle: true, size: 'Small' }),
      ...phases.flatMap(group => [text(group.thought, { weight: 'Bolder' }), ...(group.summary ? [text(group.summary)] : []),
      ...group.actions.map(a => text(a.statusGlyph + ' ' + a.tool + '：' + a.detail))]),
      ...(note ? [text(note)] : []),
    ]
    return {
      profile: 'octo/v1', card_version: '1.5', plain: status + ' · ' + summary + (note ? ' · ' + note : ''),
      card: { type: 'AdaptiveCard', version: '1.5', body }
    }
  }
  const expanded = expansion !== 'collapsed'
  return {
    template_ref: mode, state, data: {
      reasoningId, state, title: '回复进度', statusLabel: status, statusTone: tone,
      timerText: elapsed, traceExpanded: expanded, traceCollapsed: !expanded, collapsedSummary: summary,
      progressText: note || (terminal ? summary : label + ' · ' + summary),
      phases: phases.map(({ thought, summary, actions }) => ({ thought: thought + (summary ? ' · ' + summary : ''), actions })),
      ...(state === 'error' && { errorTitle: '回复未完成', errorMessage: detail || label }),
    }
  }
}

function waitFor(ms, signal) {
  if (ms <= 0 || signal.aborted) return
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

const mayRetry = status => !status || status === 429 || status >= 500
const frameFingerprint = payload => createHash('sha256').update(JSON.stringify(payload)).digest('hex')

export class Progress {
  #retryAt = 0
  constructor(api, log, telemetry) { Object.assign(this, { api, log, telemetry }) }

  async #request(fn, signal) {
    if (signal.aborted) return { ok: false }
    if (Date.now() < this.#retryAt) return { ok: false, status: 429 }
    try { return { ok: true, value: await fn() } } catch (error) {
      const status = error instanceof OctoError && Number.isInteger(error.status) ? error.status : 0
      const waf = isWafBlocked(error)
      if (waf) this.telemetry?.recordWafBlock?.()
      if (status === 429) {
        this.telemetry?.recordRateLimit429?.()
        const delay = Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 0
        this.#retryAt = Math.max(this.#retryAt, Date.now() + Math.max(5000, delay))
      }
      if (!signal.aborted) this.log(waf ? 'progress_waf_403' : status ? 'progress_http_' + status : 'progress_unavailable')
      return { ok: false, status, ...(waf ? { waf: true } : {}) }
    }
  }

  start(job, mode, signal, authorize, terminalSignal = signal, expansion = 'collapsed') {
    if (!mode || mode === 'off') return { stage() { }, trace() { }, async finish() { return false } }
    const route = { channel_id: job.channel_id ?? job.sender, channel_type: job.channel_type }
    const reasoningId = 'dsh-octo-' + (decimalId(job.message_id) ?? randomUUID())
    const started = Date.now()
    let revision = 0
    const stats = { steps: 0, calls: 0, files: 0, active: 0, failed: 0, waiting: false, recent: new Map(), pending: new Set(), timeline: new ProgressTimeline() }
    let phase = 'queued', shown, closed = false, blocked = false, timer, flight, finishing, id, format, seq = 1
    let tryCard = mode === 'auto', probeAt = started, dueAt = started + initialDelay
    let editAt, refreshAt, scheduledAt, lastFingerprint
    const active = () => !closed && !blocked && !signal.aborted
    const render = (state, detail, interrupted) => frame(format, reasoningId, state,
      Math.max(0, Math.floor((Date.now() - started) / 1000)), stats, detail, interrupted, expansion)
    const clearTimer = () => {
      clearTimeout(timer)
      timer = scheduledAt = undefined
    }
    const request = (fn, terminal = false, requestSignal = signal) => this.#request(async () => {
      if (authorize) {
        try {
          if (await authorize(requestSignal) !== true) throw new Error('progress_access_denied')
        } catch (error) {
          if (!requestSignal.aborted) blocked = true
          clearTimer()
          throw error
        }
      }
      if (blocked || requestSignal.aborted || (!terminal && closed)) throw new Error('progress_closed')
      return fn()
    }, requestSignal)
    const schedule = () => {
      if (!active() || flight) return
      const when = Math.max(dueAt, this.#retryAt)
      if (when === scheduledAt) return
      clearTimer()
      if (!Number.isFinite(when)) return
      scheduledAt = when
      timer = setTimeout(tick, Math.min(2 ** 31 - 1, Math.max(0, when - Date.now())))
      timer.unref?.()
    }
    const editDue = () => revision === shown ? refreshAt : editAt
    const flush = async () => {
      if (!active()) return
      if (id) {
        const snapshot = revision
        const payload = render(phase)
        const fingerprint = frameFingerprint(payload)
        if (fingerprint === lastFingerprint) {
          shown = snapshot
          refreshAt = Date.now() + refreshInterval
          dueAt = editDue()
          return
        }
        const result = await request(() => this.api.editProgress(route, id, payload, ++seq, true, signal))
        if (result.ok) {
          shown = snapshot
          lastFingerprint = fingerprint
        } else if (result.waf) {
          if (format === 'compact') {
            format = 'display'
            lastFingerprint = undefined
            dueAt = Date.now()
            return
          }
          id = undefined
          tryCard = false
          lastFingerprint = undefined
          if (active()) await request(() => this.api.typing(route, signal))
          dueAt = Date.now() + (this.#retryAt > Date.now() ? 0 : typingInterval)
          return
        }
        refreshAt = mayRetry(result.status) ? Date.now() + refreshInterval : Infinity
        editAt = result.ok || result.status === 429 ? Date.now() + editInterval : refreshAt
        // Keep the latest stage pending if a newer one arrived during this request.
        dueAt = result.status === 429 ? Date.now() : editDue()
        return
      }
      if (tryCard && !format && Date.now() >= probeAt) {
        const result = await request(() => this.api.cardProfile(signal))
        if (result.ok) format = cardMode(result.value)
        if ((result.ok && !format) || !mayRetry(result.status)) tryCard = false
        if (!result.ok && result.status !== 429) probeAt = Date.now() + 10_000
      }
      if (active() && tryCard && format) {
        const snapshot = revision
        const payload = render(phase)
        const result = await request(() => this.api.progressCard(route, payload, signal))
        if (result.ok && result.value) {
          id = result.value
          shown = snapshot
          lastFingerprint = frameFingerprint(payload)
          editAt = Date.now() + editInterval
          refreshAt = Date.now() + refreshInterval
          dueAt = editDue()
          return
        }
        // A definitive validation rejection or WAF 403 did not create a message.
        // Fall back compact -> display without retrying an uncertain delivery.
        if ((result.status === 400 || result.waf) && format === 'compact') {
          format = 'display'
          dueAt = Date.now()
          return
        }
        // A rejected 429 can be retried. An uncertain create may already have posted a card.
        if (result.status !== 429) tryCard = false
      }
      if (active()) await request(() => this.api.typing(route, signal))
      dueAt = Date.now() + (this.#retryAt > Date.now() ? 0 : typingInterval)
    }
    const tick = () => {
      clearTimer()
      if (!active()) return
      if (Date.now() < Math.max(dueAt, this.#retryAt)) return schedule()
      flight = Promise.resolve().then(flush).finally(() => {
        flight = undefined
        schedule()
      })
    }
    const finish = async (outcome, { detail, interrupted } = {}) => {
      closed = true
      clearTimer()
      signal.removeEventListener('abort', clearTimer)
      await flight
      const finishSignal = interrupted && outcome === 'stopped' ? terminalSignal : signal
      if (!id || blocked || finishSignal.aborted || !outcomes.includes(outcome)) return false
      const deadline = Date.now() + terminalWaitBudget
      const payload = render(outcome, detail, interrupted)
      const terminalSeq = ++seq
      for (let attempt = 0; attempt < 2; attempt++) {
        let when = Math.max(this.#retryAt, attempt ? Date.now() + editInterval : 0)
        while (when > Date.now() && !finishSignal.aborted) {
          if (when > deadline) return false
          await waitFor(when - Date.now(), finishSignal)
          when = Math.max(when, this.#retryAt)
        }
        if (finishSignal.aborted) return false
        // Identical payload and sequence make a retry safe if the previous edit landed.
        const result = await request(() => this.api.editProgress(route, id, payload, terminalSeq, false, finishSignal), true, finishSignal)
        if (result.ok) return true
        if (blocked) return false
        if (!mayRetry(result.status)) return false
      }
      return false
    }
    if (!signal.aborted) signal.addEventListener('abort', clearTimer, { once: true })
    schedule()
    const changed = () => {
      revision++
      if (id && !flight) {
        dueAt = Math.min(dueAt, editDue())
        schedule()
      }
    }
    return {
      stage(next) {
        if (!active()) return
        if (next === 'approval') { if (!stats.approval) { stats.approval = true; changed() }; return }
        if (next === 'running' && stats.approval) { stats.approval = false; changed() }
        if (next === 'answering') next = 'responding'
        if (stages.includes(next) && next !== phase && (next === 'background' || phase === 'background')) {
          phase = next; changed(); return
        }
        if (!active() || stages.indexOf(next) <= stages.indexOf(phase)) return
        phase = next
        changed()
      },
      trace(event) {
        if (!active()) return
        if (event?.kind === 'note') {
          const value = safeProgressText(event.text, 800)
          if (!value) return
          stats.timeline.observe({ ...event, text: value }); changed(); return
        }
        if (event?.kind === 'step-end') { stats.timeline.observe(event); changed(); return }
        if (event?.kind === 'step') stats.steps = Math.min(999, stats.steps + 1)
        else if (event?.kind === 'question-open' || event?.kind === 'question-closed') {
          const waiting = event.kind === 'question-open'
          if (stats.waiting === waiting) return
          stats.waiting = waiting
        }
        else if (event?.kind === 'tool-start' && typeof event.id === 'string' && event.id.length <= 256 && !stats.pending.has(event.id)
          && stats.pending.size < 128) {
          stats.calls = Math.min(999, stats.calls + 1)
          stats.pending.add(event.id)
          stats.active = stats.pending.size
          stats.recent.set(event.id, { label: safeProgressText(event.title, 100) || toolLabels.get(event.name) || progressToolName(event.name), status: 'active' })
          if (stats.recent.size > 4) stats.recent.delete(stats.recent.keys().next().value)
        } else if (event?.kind === 'tool-end' && stats.pending.delete(event.id)) {
          stats.active = stats.pending.size
          if (event.failed) stats.failed = Math.min(999, stats.failed + 1)
          const row = stats.recent.get(event.id)
          if (row) row.status = event.failed ? 'failed' : 'done'
        } else if (event?.kind === 'file-sent') stats.files = Math.min(5, stats.files + 1)
        else return
        stats.timeline.observe(event, safeProgressText(event.title, 100) || toolLabels.get(event.name) || progressToolName(event.name))
        changed()
      },
      finish: (outcome, options) => finishing ??= finish(outcome, options),
    }
  }
}
