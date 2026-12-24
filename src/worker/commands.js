import { permitsRoute } from '../octo.js'
import { CHANNEL_API_OPERATIONS as operationSpecs } from '../channel-api.js'
import { deferredFormSpecs } from '../deferred-forms.js'
import { OCTO_STOP, isValidModelArg } from '../im-controls.js'
import { operationAvailable } from '../channel-operation-policy.js'
import { validateChannelOverride } from '../channel-overrides.js'
import { buildHandoffSummary } from '../handoff-summary.js'

export const safeCommand = (config, job) => (job.channel_type === 1
  ? config.dmCommands === 'safe' && (job.sender === config.ownerUid || config.allowed.has(job.sender))
  : config.groupCommands === 'safe' && job.sender === config.ownerUid && !job.ambient)

// Chat admission is separate from tools. Owner identity comes from the Bot's
// official verified identity (User Bot verify-bot; App Bot registration).
export function authorizedTools(config, job) {
  if (config.toolScope === 'admitted') return true // Caller must still pass channel admission.
  if (config.toolScope === 'owner') return !!config.ownerUid && job.sender === config.ownerUid
  return job.channel_type === 1 && (config.senderPolicy === 'allowlist'
    ? config.allowed.has(job.sender)
    : config.senderPolicy === 'octo' && !!config.ownerUid && job.sender === config.ownerUid)
}

export const textCommands = {
  help: '可用命令：/help 帮助、/status 当前会话状态、/new 新会话、/stop 停止当前任务、/compact 压缩会话上下文、/rules 查看规则、/tools 查看可用工具、/model [模型|预设|default] 查看或切换当前频道模型。',
  status: 'DSH 已收到这条消息，当前会话可以正常处理消息。',
  new: '已开启新会话，旧会话记录仍可在 DSH 查看。',
}

function countJobs(worker) {
  const active = worker.activeByRoute.size
  let queued = 0
  try {
    const rows = worker.store?.overview?.()?.counts ?? []
    for (const row of rows) {
      if (['queued', 'ready'].includes(row.state)) queued += Number(row.total ?? 0)
    }
  } catch {}
  return { active, queued }
}

export const commandMethods = {
  handleStop(message) {
    const key = JSON.stringify([message.channelType, message.channelId ?? message.sender])
    const active = this.activeByRoute.get(key), config = this.config
    const request = { sender: message.sender, channel_type: message.channelType, channel_id: message.channelId,
      message_id: message.messageId, ambient: message.ambient }
    const authorized = () => this.config === config && !this.stopIntake && safeCommand(config, request)
      && permitsRoute(config, request.sender, request.channel_type, request.channel_id)
    if (!authorized() || this.stopControls.size >= 16) return
    const budget = AbortSignal.timeout(8000)
    const signal = this.intakeSignal ? AbortSignal.any([budget, this.intakeSignal]) : budget
    const work = (async () => {
      signal.throwIfAborted()
      if (config.botKind === 'app' && !await this.api.allowsMessage(config, request, signal)) return
      signal.throwIfAborted()
      if (!authorized()) return
      const target = active?.job
      const matching = target && request.sender === target.sender && request.channel_type === target.channel_type
        && request.channel_id === (target.channel_id ?? target.sender)
        && (!message.stopSentAt || message.stopSentAt * 1000 + 999 >= active.startedAt)
        && (!message.messageSeq || !target.message_seq || message.messageSeq > target.message_seq)
      let stopped = false
      if (matching && this.activeByRoute.get(key) === active && !active.controller.signal.aborted
        && this.store.stopWork(target.seq, active.merged)) {
        active.question = active.questions.current?.binding
        active.controller.abort(OCTO_STOP)
        this.log('stopped_by_user')
        stopped = true
      }
      await this.api.send(request.channel_id, stopped
        ? '已请求停止当前任务，后续回复和文件交付将停止。已完成的操作不会撤销。'
        : '当前频道没有可由你停止的正在处理的任务。', signal, request.channel_type)
    })().catch(() => { if (!signal.aborted) this.log('stop_control_unconfirmed') })
    this.stopControls.add(work)
    void work.finally(() => this.stopControls.delete(work))
  },

  async handleCommand(command, commandArg, { config, channelConfig, channelType, recipient, route, job, conversation, toolsAllowed, signal }) {
    if (command === 'help') return textCommands.help
    if (command === 'new') {
      let handoffText = ''
      if (config.handoffOnNew === true && typeof this.store?.recentTurns === 'function') {
        try {
          const summary = buildHandoffSummary(this.store.recentTurns(conversation, 5))
          if (summary.count > 0) handoffText = `\n\n上轮交接摘要：\n${summary.text}`
        } catch {}
      }
      this.store.session(conversation, config.idleMinutes, Date.now(), true)
      return handoffText ? `${textCommands.new}${handoffText}` : textCommands.new
    }
    if (command === 'compact') {
      const session = this.store?.session?.(conversation, config.idleMinutes)
      if (!session?.created || !session.session_id) {
        return '当前频道尚未建立可压缩的会话。'
      }
      if (typeof this.host?.compactSession !== 'function') {
        return '当前 DSH 宿主不支持原生会话压缩。'
      }
      const outcome = await this.host.compactSession(session.session_id, signal, channelConfig)
      if (outcome?.ok) {
        this.telemetry?.recordCompaction?.()
        return outcome.compacted
          ? '已通过 DSH 原生压缩完成上下文瘦身，后续对话将继续保留关键摘要。'
          : '当前会话上下文较短，暂无需压缩。'
      }
      if (outcome?.reason === 'session_busy' || outcome?.reason === 'busy') {
        return '当前会话正在执行任务，请等待完成后再执行 /compact。'
      }
      if (outcome?.reason === 'compaction_unavailable') {
        return '当前 DSH 宿主未启用 compaction 服务。'
      }
      return '会话压缩未完成，请稍后重试。'
    }
    if (command === 'status') {
      const kind = config.botKind === 'app' ? 'app' : 'user'
      const transport = config.transport ?? 'events'
      const model = channelConfig.provider && channelConfig.model
        ? `${channelConfig.provider}/${channelConfig.model}`
        : (this.host?.modelSelection?.(channelConfig)
          ? (() => { try { const s = this.host.modelSelection(channelConfig); return `${s.provider}/${s.model}` } catch { return 'default' } })()
          : 'default')
      const rawPreset = channelConfig.agentPreset
      const preset = !rawPreset || rawPreset === 'octo-text'
        ? `跟随 DSH 默认 (${this.host?.ctx?.agentPresets?.defaultId || 'standard'})`
        : rawPreset
      const { active, queued } = countJobs(this)
      const eventRec = this.store?.eventRecovery?.()
      const dirRec = this.store?.directoryRecovery?.()
      const recoverySummary = eventRec ? `event=${eventRec.ready ? 'ready' : eventRec.failed ? 'failed' : 'pending'}` : 'event=n/a'
      const dirSummary = dirRec?.startedAt ? `, dir=${dirRec.ready ? 'ready' : dirRec.failed ? 'failed' : 'pending'}` : ''
      const snap = this.telemetry?.snapshot?.()
      const wafBlocks = snap?.wafBlockedCount ?? (Number.isInteger(this.progress?.wafBlockedCount) ? this.progress.wafBlockedCount : 0)
      const wafProfile = this.progress?.profile ?? 'compact'
      const ttftLine = snap?.avgTtftMs != null ? ` | 平均首字 ${snap.avgTtftMs}ms` : ''
      return [
        `状态：在线`,
        `身份：${config.botUid ?? 'unknown'} (${kind})`,
        `传输：${transport}`,
        `模型：${model}${channelConfig.overridden ? ' (频道覆盖)' : ''} | 预设：${preset}`,
        `工作区：${config.cwd}`,
        `任务：处理中 ${active} / 排队 ${queued}${ttftLine}`,
        `恢复：${recoverySummary}${dirSummary} | 卡片/WAF：${wafProfile} (blocks=${wafBlocks})`,
      ].join('\n')
    }
    if (command === 'rules') {
      if (channelType === 1) return '私聊会话不使用频道规则（无独立或继承规则）。'
      try {
        const docs = await this.api.rules(channelType, recipient, channelConfig.threadRuleMode, signal)
        const list = Array.isArray(docs) ? docs : []
        const hasGroup = list.some(d => d?.kind === 'group')
        const hasThread = list.some(d => d?.kind === 'thread')
        const source = hasGroup && hasThread ? 'inherited' : (hasThread || hasGroup ? 'independent' : 'none')
        const sourceLabel = source === 'inherited' ? 'inherited（子区继承父群规则）'
          : source === 'independent' ? 'independent（独立规则）' : 'none（无规则）'
        const totalChars = list.reduce((sum, d) => sum + (typeof d?.markdown === 'string' ? d.markdown.length : 0), 0)
        const totalBytes = list.reduce((sum, d) => sum + (typeof d?.markdown === 'string' ? Buffer.byteLength(d.markdown, 'utf8') : 0), 0)
        const versions = list.map(d => `${d.kind}:v${d.version ?? 0}(${d.status ?? 'empty'})`).join(', ') || '无'
        return [
          `规则来源：${sourceLabel}`,
          `模式：${channelConfig.threadRuleMode}`,
          `长度：${totalChars} 字符 / ${totalBytes} 字节`,
          `文档：${versions}`,
        ].join('\n')
      } catch (error) {
        if (signal.aborted) throw error
        return '读取当前频道规则失败，请稍后重试。'
      }
    }
    if (command === 'tools') {
      const permission = toolsAllowed ? (config.toolPermission ?? 'text-only') : 'text-only'
      const toolScope = channelConfig.toolScope ?? config.toolScope ?? 'private'
      const sourceChannel = this.api?.channel
      const mountedOps = permission === 'text-only' || !sourceChannel
        ? []
        : operationSpecs.filter(spec => operationAvailable(spec, { config, job, channel: sourceChannel, toolsAllowed }))
      const extraCount = (permission !== 'text-only' && sourceChannel)
        ? 1 + (toolsAllowed ? 1 + deferredFormSpecs.length : 0)
        : 0
      const mountedCount = mountedOps.length + extraCount
      return [
        `权限级别：${permission}`,
        `工具范围 (toolScope)：${toolScope}`,
        `已挂载工具数：${mountedCount}`,
        `附件开关：${config.allowFiles ? '已开启' : '已关闭'}`,
      ].join('\n')
    }
    if (command === 'model') {
      const currentModel = channelConfig.provider && channelConfig.model
        ? `${channelConfig.provider}/${channelConfig.model}`
        : (() => {
            try {
              const sel = this.host?.modelSelection?.(channelConfig)
              return sel?.provider && sel?.model ? `${sel.provider}/${sel.model}` : 'default'
            } catch { return 'default' }
          })()
      const currentPreset = !channelConfig.agentPreset || channelConfig.agentPreset === 'octo-text'
        ? `跟随 DSH 默认 (${this.host?.ctx?.agentPresets?.defaultId || 'standard'})`
        : channelConfig.agentPreset
      if (!commandArg) {
        const lines = [
          `当前频道模型：${currentModel}`,
          `当前预设：${currentPreset}`,
          `来源：${channelConfig.overridden ? '频道覆盖' : '账号默认'}`,
          `切换示例：/model <provider>/<model> | /model <preset> | /model default`,
        ]
        try {
          const presets = this.host?.ctx?.get?.('agentPresets')
          if (typeof presets?.compositionInventory === 'function') {
            const rows = await presets.compositionInventory()
            const ids = (rows ?? []).filter(r => !r?.broken).map(r => r?.id ?? r?.presetId).filter(Boolean)
            if (ids.length) lines.push(`可用预设：${ids.slice(0, 8).join(', ')}`)
          }
        } catch {}
        return lines.join('\n')
      }
      if (!isValidModelArg(commandArg)) {
        return '无效的模型或预设参数，仅允许安全的单行 ASCII 标识符。'
      }
      const isOperator = job.channel_type === 1
        ? (job.sender === config.ownerUid || config.allowed?.has?.(job.sender))
        : (!!config.ownerUid && job.sender === config.ownerUid)
      if (!isOperator) {
        return '仅账号所有者或授权操作员可切换频道模型。'
      }
      if (commandArg === 'default' || commandArg === 'reset') {
        const existing = { ...(this.config.channelOverrides?.[recipient] ?? this.store?.getChannelOverride?.(recipient)?.override ?? {}) }
        delete existing.provider
        delete existing.model
        delete existing.reasoningEffort
        delete existing.agentPreset
        if (Object.keys(existing).length > 0) {
          this.config.channelOverrides = { ...(this.config.channelOverrides ?? {}), [recipient]: existing }
          this.store?.setChannelOverride?.(recipient, existing)
        } else {
          const nextMap = { ...(this.config.channelOverrides ?? {}) }
          delete nextMap[recipient]
          this.config.channelOverrides = nextMap
          this.store?.deleteChannelOverride?.(recipient)
        }
        return '已恢复当前频道的模型与预设为账号默认设置。'
      }
      let nextOverride
      const slashIndex = commandArg.indexOf('/')
      if (slashIndex > 0 && slashIndex < commandArg.length - 1) {
        const provider = commandArg.slice(0, slashIndex)
        const model = commandArg.slice(slashIndex + 1)
        const llm = this.host?.ctx?.get?.('llm')
        if (typeof llm?.listModels === 'function') {
          try {
            const models = await llm.listModels(provider)
            if (Array.isArray(models) && !models.some(m => m?.id === model || m?.model === model)) {
              return `模型不可用：${provider}/${model}`
            }
          } catch {
            return `无法验证模型可用性：${provider}/${model}`
          }
        }
        nextOverride = { provider, model }
      } else {
        const presets = this.host?.ctx?.get?.('agentPresets')
        if (typeof presets?.compositionInventory === 'function') {
          try {
            const rows = await presets.compositionInventory()
            const allowedIds = new Set(['octo-text', ...(rows ?? []).filter(r => !r?.broken).map(r => r?.id ?? r?.presetId).filter(Boolean)])
            if (!allowedIds.has(commandArg)) {
              return `预设不可用：${commandArg}`
            }
          } catch {
            return `无法验证预设可用性：${commandArg}`
          }
        }
        nextOverride = { agentPreset: commandArg === 'octo-text' ? '' : commandArg }
      }
      const validated = validateChannelOverride(nextOverride)
      const existing = this.config.channelOverrides?.[recipient] ?? this.store?.getChannelOverride?.(recipient)?.override ?? {}
      const merged = validateChannelOverride({ ...existing, ...validated })
      this.config.channelOverrides = { ...(this.config.channelOverrides ?? {}), [recipient]: merged }
      this.store?.setChannelOverride?.(recipient, merged)
      return nextOverride.model
        ? `已更新当前频道模型为：${nextOverride.provider}/${nextOverride.model}`
        : `已更新当前频道预设为：${nextOverride.agentPreset || '跟随 DSH 默认'}`
    }
    return textCommands[command] ?? textCommands.help
  },
}
