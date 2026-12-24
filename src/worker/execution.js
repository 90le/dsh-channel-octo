import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { channelSequence, decimalId, OctoError, permitsRoute } from '../octo.js'
import { downloadAttachment, prepareAttachment } from '../octo-media.js'
import { readDeliverable } from '../dsh-media.js'
import { createCard } from '../octo-cards.js'
import { boundedMarkdown, mentionGuidance } from '../outbound-text.js'
import { CHANNEL_API_OPERATIONS as operationSpecs } from '../channel-api.js'
import { apiErrorCode } from '../api-errors.js'
import { spec as displayCardSpec, sendDisplayCard } from '../display-card.js'
import { voiceTool } from '../voice-tool.js'
import { formToolSpec } from '../form-tool.js'
import { deferredFormSpecs, publishDeferredForm, manageDeferredForm } from '../deferred-forms.js'
import { OCTO_STOP } from '../im-controls.js'
import { octoQuoteFromHistory } from '../octo-quote.js'
import { operationAvailable } from '../channel-operation-policy.js'
import { OBO_SEND_CONTRACT, OBO_SEND_TOOL } from '../obo-send.js'
import { resolveChannelConfig } from '../channel-overrides.js'
import { authorizedTools, safeCommand } from './commands.js'
import { deliveryProfile, deliveryMediaProfile } from './delivery.js'

function asksForFile(input) {
  return /(?:发送|发给|发我|回传|传给|交付|附上).{0,14}(?:文件|附件)|(?:文件|附件).{0,14}(?:发送|发给|发我|回传|传给|交付)|\b(?:send|attach|deliver)\b.{0,24}\b(?:file|attachment)\b/iu.test(input)
}

async function materializeInput(config, meta, signal) {
  const descriptors = meta.attachments ?? (meta.attachment ? [meta.attachment] : [])
  if (!descriptors.length) return { attachments: [], order: meta.parts }
  const attachments = [], indices = new Map()
  const budget = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
  let total = 0
  for (const [i, descriptor] of descriptors.entries()) {
    try {
      budget.throwIfAborted()
      if (total + (descriptor.size ?? 0) > 40 * 1024 * 1024) continue
      const attachment = await downloadAttachment(config, descriptor, budget)
      if (total + attachment.bytes.length > 40 * 1024 * 1024) continue
      total += attachment.bytes.length
      indices.set(i, attachments.length)
      attachments.push(attachment)
    } catch {
      signal.throwIfAborted()
    }
  }
  const unavailable = { text: '【附件未能读取】' }
  if (!meta.parts && !attachments.length) throw new OctoError('attachment_unavailable')
  return { attachments, order: meta.parts?.map(part =>
    Number.isInteger(part.media) ? (indices.has(part.media) ? { ...part, media: indices.get(part.media) } : unavailable) : part) }
}

function authoredCard(reply) {
  const match = /^```octo-card\s*\n([\s\S]{1,2300})\n```$/u.exec(reply.trim())
  if (!match) return
  try {
    const form = JSON.parse(match[1])
    if (!form || typeof form.text !== 'string' || Object.keys(form).some(key => key !== 'title' && key !== 'text')) return
    return { form, fallback: createCard(form).plain }
  } catch {}
}

const hostIssues = new Set(['session_busy', 'session_timeout', 'session_preset_conflict',
  'deferred_session_unavailable', 'deferred_configuration_changed',
  'delivery_access_changed',
  'missing_host_model', 'shared_turn_not_forwarded', 'prompt_discarded', 'no_confirmed_final_text', 'background_reply_pending',
  'session_missing', 'session_open_failed', 'session_flush_failed', 'session_turn_failed', 'missing_scoped_rule_context',
  'missing_scoped_tool_controls', 'missing_host_permission', 'session_requires_owned_writer', 'dsh_attachment_rejected', 'dsh_attachment_storage_unavailable'])

const failureDetails = {
  deferred_session_unavailable: '这张表单对应的原会话已不可用，未另开会话执行。请重新发起任务。',
  deferred_configuration_changed: '这张表单发布后的工作区、模型或工具权限已变更，未按新配置执行旧表单。请重新发起。',
  delivery_access_changed: '账号设置或频道权限已变更，剩余交付已停止。请在 DSH 查看已执行的结果。',
  session_busy: '此 DSH 会话正由另一个回合使用，请待当前回合结束后继续。',
  session_timeout: '本次处理超时。可能已有工具执行，请先在 DSH 核对进度再决定是否继续。',
  session_preset_conflict: '当前会话的 Agent 预设与账号设置不一致，请新建会话后继续。',
  missing_host_model: 'DSH 尚未提供可用模型，请在账号设置中选择可用模型。',
  missing_host_permission: '当前 DSH 权限策略不可用，请检查账号权限设置。',
  dsh_attachment_rejected: 'DSH 未接受本条附件，请核对文件格式及模型能力。',
  dsh_attachment_storage_unavailable: 'DSH 附件存储暂不可用，请检查服务状态。',
  attachment_unavailable: '本条附件未能读取，请核对附件是否仍可下载。',
  no_confirmed_final_text: 'DSH 没有提交可确认的最终回复。请先在 DSH 查看执行结果，避免重复操作。',
  background_reply_pending: 'DSH 的后台结果暂未触发主对话续跑。本次没有发送最终结果，请在 DSH 核查执行记录与自动唤醒设置。',
  shared_turn_not_forwarded: '此回合混入了其他来源的输入，回复保留在 DSH 中，请在那里查看。',
  api_permission_denied: 'Octo 拒绝了此次访问，请检查 Bot 的成员身份和当前频道权限。',
  api_authentication_failed: 'Octo 令牌认证失败，请在账号设置中重新验证令牌。',
  api_disabled: 'Octo 服务端尚未开启此功能，请检查服务配置。',
  api_unavailable: 'Octo 功能服务暂不可用，请先核对服务及已执行操作的状态。',
  api_unsupported: '当前 Octo Bot 类型或服务端不支持此操作。',
  api_rate_limited: 'Octo 暂时限制了请求频率，请先核对处理状态后再继续。',
}
const unknownFailure = '本次回复未完成。请先在 DSH 查看执行状态，再决定是否继续，避免重复操作。'

async function autoTranscribeAudio(worker, config, channelConfig, attachments, signal) {
  if (config.allowFiles !== true || channelConfig.autoTranscribeVoice !== true) return ''
  if (!Array.isArray(attachments) || !attachments.length) return ''
  const useOcto = config.botKind !== 'app' && typeof worker.api?.transcribe === 'function'
  const voice = useOcto ? voiceTool(worker.api, attachments) : undefined
  const hostStt = typeof worker.host?.transcribeAudio === 'function'
  if (!voice && !hostStt) return ''
  const maxAudioBytes = 16 * 1024 * 1024
  const transcripts = []
  for (const [index, file] of attachments.entries()) {
    if (!/^audio\//i.test(file?.mime ?? '') || !(file?.bytes instanceof Uint8Array)) continue
    if (file.bytes.byteLength === 0 || file.bytes.byteLength > maxAudioBytes) {
      worker.log('auto_transcribe_skipped_size')
      continue
    }
    let text = ''
    if (voice) {
      try {
        const result = await voice.execute({ attachment: index, mode: 'append' }, signal)
        if (typeof result?.text === 'string' && result.text.trim()) text = result.text.trim()
      } catch {
        signal.throwIfAborted()
        worker.log('auto_transcribe_failed')
      }
    }
    if (!text && hostStt) {
      try {
        const fallback = await worker.host.transcribeAudio(file, signal)
        if (typeof fallback === 'string' && fallback.trim()) text = fallback.trim()
      } catch {
        signal.throwIfAborted()
        worker.log('auto_transcribe_host_failed')
      }
    }
    if (text) transcripts.push(text)
  }
  return transcripts.length ? `【语音自动转写】\n${transcripts.join('\n')}` : ''
}

export const executionMethods = {
  async channelContext(config, route, job, meta, signal) {
    const group = route.channel_type === 2 || route.channel_type === 5
    const before = channelSequence(job.message_seq)
    const source = group ? (route.channel_type === 2 ? '当前群主区' : '当前子区') : '当前私聊'
    if (!group && !meta.quoteId) return
    let members = []
    if (group && this.api.channel?.members) {
      const cacheKey = `${route.channel_type}:${route.channel_id}`
      const cached = this.memberCache?.get(cacheKey)
      if (cached && cached.expiresAt > Date.now()) {
        members = cached.members
      } else {
        try {
          members = await this.api.channel.members(route, signal)
          if (this.memberCache) {
            if (this.memberCache.size >= 128) this.memberCache.delete(this.memberCache.keys().next().value)
            this.memberCache.set(cacheKey, { members, expiresAt: Date.now() + 30_000 })
          }
        } catch { signal.throwIfAborted(); this.log('channel_members_unavailable') }
      }
    }
    let result
    if ((before || meta.quoteId) && typeof this.api.recentMessages === 'function') {
      try { result = await this.api.recentMessages(config, { ...route, ...(meta.directoryRecovery ?? {}) }, before, signal, meta.quoteId) }
      catch { signal.throwIfAborted(); this.log('channel_history_unavailable') }
    }
    const quote = meta.quoteId && result?.rows.find(row => row.messageId === meta.quoteId)
    const quotedMessageId = meta.parts?.[0]?.octoQuote?.messageId ?? meta.quoteId
    let rows = group && before ? (result?.rows ?? []).filter(row =>
      row.seq < before && row.messageId !== job.message_id && row.messageId !== quotedMessageId && row.sender !== config.botUid) : []
    rows = rows.slice(-12)
    return {
      source, status: !group ? 'quote-only' : !before ? 'position-unavailable' : !result ? 'unavailable'
        : rows.length ? 'recent-only' : 'empty',
      ...(quote && { quote: octoQuoteFromHistory(quote, members.find(m => m.uid === quote.sender)?.name) }),
      ...(group && { history: rows.map(({ seq, sender, text }) => ({ seq, sender, text,
        ...(members.find(m => m.uid === sender)?.name && { name: members.find(m => m.uid === sender).name }) })),
        members: members.slice(0, 80).map(({ uid, name, robot, role }) => ({ uid, name, robot, role })),
        membersTruncated: members.length > 80, requester: job.sender }),
    }
  },

  effectiveChannelConfig(config, channelId) {
    const persisted = this.store?.listChannelOverrides?.() ?? {}
    const mergedOverrides = { ...persisted, ...(config.channelOverrides ?? {}) }
    return resolveChannelConfig({ ...config, channelOverrides: mergedOverrides }, channelId)
  },

  async process(job, signal, activeWork) {
    const state = activeWork ?? this
    const bridge = state.questions
    signal.throwIfAborted()
    const sourceConfig = this.config
    const sourceChannel = this.api.channel
    const config = { ...sourceConfig }
    const host = this.host
    const channelType = job.channel_type
    const recipient = job.channel_id ?? job.sender
    let meta = job.metadata ? JSON.parse(job.metadata) : {}
    if (['stop', 'card', 'choose'].includes(meta.command)) {
      this.store.discard(job.seq, 'inactive_command')
      return
    }
    if (meta.directoryRecovery) job = { ...job, directoryRecovery: meta.directoryRecovery }
    if (!permitsRoute(config, job.sender, channelType, recipient)) {
      this.store.review(job.seq, 'route_not_allowed')
      return
    }
    if (job.directoryRecovery || config.botKind === 'app' || job.ambient || config.senderPolicy === 'octo' || (channelType !== 1 && config.channelPolicy === 'joined')) {
      try {
        const allowed = await this.api.allowsMessage(config, job, signal)
        signal.throwIfAborted()
        if (!allowed) {
          this.store.discard(job.seq, 'octo_access_denied')
          return
        }
      } catch (error) {
        if (signal.reason === OCTO_STOP) throw OCTO_STOP
        if (signal.aborted) return
        const issue = 'access_' + (error instanceof OctoError ? error.code : 'internal_error')
        this.store.discard(job.seq, issue, 'review')
        this.log(issue)
        return
      }
    }
    const route = { channel_id: recipient, channel_type: channelType }
    const names = this.api.navigationNames?.(channelType, recipient)
    if (channelType !== 1 && typeof this.api.refreshNavigation === 'function') {
      const key = channelType + ':' + recipient, now = Date.now()
      this.nameRefreshes ??= new Map()
      if ((this.nameRefreshes.get(key) ?? 0) <= now) {
        if (this.nameRefreshes.size >= 512) this.nameRefreshes.delete(this.nameRefreshes.keys().next().value)
        this.nameRefreshes.set(key, now + 5 * 60_000)
        void this.api.refreshNavigation(sourceConfig, channelType, recipient,
          AbortSignal.any([signal, AbortSignal.timeout(8000)])).then(rows => {
          if (!signal.aborted && this.config === sourceConfig && !this.stopIntake) this.store.rememberNavigationNames(rows)
        }).catch(() => {})
      }
    }
    if (names?.length) {
      try { this.store.rememberNavigationNames(names) } catch { this.log('channel_navigation_names_unavailable') }
    }
    if (meta.deferredForm) job = { ...job, deferredForm: true }
    if (job.state !== 'queued' && (!/^[a-f0-9]{64}$/.test(meta.deliveryProfile ?? '')
      || meta.deliverables?.length && !/^[a-f0-9]{64}$/.test(meta.deliveryMediaProfile ?? ''))) {
      this.store.review(job.seq, 'delivery_profile_unavailable')
      for (const seq of meta.merged ?? []) this.store.review(seq, 'delivery_profile_unavailable')
      this.log('delivery_profile_unavailable')
      return
    }
    const profile = meta.deliveryProfile ?? deliveryProfile(sourceConfig, job)
    const mediaProfile = meta.deliveryMediaProfile ?? deliveryMediaProfile(sourceConfig)
    const authorizeDelivery = (options, active = signal) => this.deliveryAccess(job, profile, active, { ...options, mediaProfile })
    if ((meta.command || meta.cardAction) && !safeCommand(config, job)) {
      this.store.discard(job.seq, 'command_not_allowed')
      return
    }
    if ((meta.attachment || meta.attachments?.length) && !config.allowFiles) {
      this.store.discard(job.seq, 'files_disabled')
      return
    }
    let progress
    let merged = meta.merged ?? []
    if (activeWork) {
      activeWork.merged = merged
      activeWork.authorizeTerminal = () => authorizeDelivery({}, activeWork.terminalSignal)
    }
    if (job.state === 'queued') {
      let readReceiptPromise
      if (this.api.readReceipt && decimalId(job.message_id)) {
        // Launch read receipt in parallel with rules/context lookup, then settle before host.run.
        readReceiptPromise = Promise.resolve(this.api.readReceipt(route, job.message_id, signal))
          .catch(() => { if (!signal.aborted) this.log('read_receipt_unavailable') })
      }
      const channelConfig = this.effectiveChannelConfig(config, recipient)
      const effectiveThreadRuleMode = channelConfig.threadRuleMode ?? config.threadRuleMode
      let rules
      if (channelType !== 1 && !meta.command && !meta.cardAction) {
        try {
          rules = await this.api.rules(channelType, recipient, effectiveThreadRuleMode, signal)
        } catch (error) {
          if (signal.reason === OCTO_STOP) throw OCTO_STOP
          if (signal.aborted) return
          const code = error instanceof OctoError ? error.code : 'internal_error'
          this.store.review(job.seq, 'rules_' + code)
          this.log('rules_' + code)
          return
        }
      }
      signal.throwIfAborted()
      const inheritance = channelType === 5 && effectiveThreadRuleMode === 'inherit-group' ? ['inherit-group'] : []
      const toolsAllowed = authorizedTools(config, job)
      const capability = channelType !== 1 ? ['channel-v1', toolsAllowed ? 'dsh' : 'octo'] : []
      const hasSessionOverride = channelConfig.overridden && (
        (channelConfig.provider && channelConfig.provider !== (config.provider ?? ''))
        || (channelConfig.model && channelConfig.model !== (config.model ?? ''))
        || (channelConfig.agentPreset && channelConfig.agentPreset !== (config.agentPreset ?? ''))
        || (channelConfig.threadRuleMode !== (config.threadRuleMode ?? 'thread-only'))
      )
      const overrideKey = hasSessionOverride
        ? ['ov:' + createHash('sha256').update(JSON.stringify([
            channelConfig.provider, channelConfig.model, channelConfig.reasoningEffort,
            channelConfig.agentPreset, channelConfig.threadRuleMode,
          ])).digest('hex').slice(0, 12)]
        : []
      const conversation = config.sessionProfile
        ? JSON.stringify([channelType, recipient, inheritance[0] ?? null, config.sessionProfile, ...capability, ...overrideKey])
        : channelType === 1
          ? (overrideKey.length ? JSON.stringify([1, job.sender, ...overrideKey]) : job.sender)
          : JSON.stringify([channelType, recipient, ...inheritance, ...capability, ...overrideKey])
      this.store.running(job.seq)
      let deliverables, card, targetFileAttempted = false
      try {
        let reply
        if (meta.command) {
          reply = await this.handleCommand(meta.command, meta.commandArg, {
            config, channelConfig, channelType, recipient, route, job, conversation, toolsAllowed, signal,
          })
        } else if (meta.cardAction) {
          reply = meta.cardAction.selection === 'A' || meta.cardAction.selection === 'B'
            ? '已确认：选项 ' + meta.cardAction.selection + '。' : '已确认。'
        } else {
          progress = this.progress.start(job, config.progress, signal, active => authorizeDelivery({}, active), activeWork?.terminalSignal, channelConfig.progressExpansion ?? config.progressExpansion)
          if (activeWork) activeWork.progress = progress
          const [material, channelContext] = await Promise.all([
            materializeInput(config, meta, signal),
            this.channelContext(config, route, job, meta, signal),
            ...(readReceiptPromise ? [readReceiptPromise] : []),
          ])
          const { attachments, order } = material
          const voice = config.allowFiles && config.botKind !== 'app' ? voiceTool(this.api, attachments) : undefined
          const autoTranscript = await autoTranscribeAudio(this, config, channelConfig, attachments, signal)
          if (meta.deferredForm && (meta.deferredForm.profile !== profile || meta.deferredForm.conversation !== conversation
            || !toolsAllowed || !meta.deferredForm.model?.policy
            || host.modelProfile?.() !== meta.deferredForm.model.policy)) throw new Error('deferred_configuration_changed')
          if (meta.deferredForm) await this.liveToolAccess(job, signal)
          let session = meta.deferredForm
            ? this.store.boundSession(conversation, meta.deferredForm.sessionId)
            : this.store.session(conversation, config.idleMinutes)
          if (!session) throw new Error('deferred_session_unavailable')
          if (session.created && await host.exists?.(session.session_id, signal) === false) {
            if (meta.deferredForm) throw new Error('deferred_session_unavailable')
            this.store.forgetSession(session.session_id)
            session = this.store.session(conversation)
          }
          if (this.isArchived?.(session.session_id)) {
            if (meta.deferredForm) throw new Error('deferred_session_unavailable')
            session = this.store.session(conversation, config.idleMinutes, Date.now(), true)
          }
          if (activeWork) activeWork.sessionId = session.session_id
          this.store.running(job.seq, session.session_id)
          const isFileOnly = attachments.length > 0 && !job.input.trim()
          const canMerge = () => !meta.deferredForm && config.transport === 'websocket' && !this.paused && this.config.sendMode === 'steer'
            && this.config === sourceConfig && permitsRoute(this.config, job.sender, channelType, recipient)
          const nextSupplement = () => {
            const head = activeWork ? this.store.followupHead(job) : this.store.steerCandidate(job)
            if (!activeWork) return head && this.steering.has(head.message_id) ? head : undefined
            if (head?.state === 'queued' && head.sender === job.sender && this.followups.has(head.message_id)) return head
            if (!isFileOnly) return
            const next = this.store.steerCandidate(job)
            if (next && this.followups.get(next.message_id)?.anchor === activeWork.job.seq) return next
          }
          if (isFileOnly && canMerge() && !nextSupplement()) await delay(1000, undefined, { signal })
          const instructions = []
          if (canMerge()) {
            for (let i = 0; i < 4; i++) {
              const next = nextSupplement()
              if (!next || next.sender !== job.sender || next.metadata || !next.input) break
              this.store.running(next.seq, session.session_id)
              this.steering.delete(next.message_id)
              this.followups.delete(next.message_id)
              merged.push(next.seq)
              instructions.push(next.input)
            }
          }
          const supplement = instructions.length ? '\n\n【同一用户补充的要求】\n' + instructions.join('\n') : ''
          const transcriptPrefix = autoTranscript ? autoTranscript + '\n\n' : ''
          const input = transcriptPrefix + job.input + supplement
          const inputOrder = (supplement || transcriptPrefix) ? [
            ...(transcriptPrefix ? [{ text: transcriptPrefix }] : []),
            ...(order ?? [...(job.input.trim() ? [{ text: job.input }] : []), ...attachments.map((_, media) => ({ media }))]),
            ...(supplement ? [{ text: supplement }] : []),
          ] : order
          const authorCard = safeCommand(config, job) && !attachments.length
            && /卡片|\bcard\b/iu.test(input)
          const availableOperation = spec => operationAvailable(spec, { config, job, channel: sourceChannel, toolsAllowed })
          const oboActive = () => !signal.aborted && !this.stopIntake
            && (activeWork ? this.activeByRoute.get(activeWork.key) === activeWork : this.currentJob === job)
            && this.config === sourceConfig && this.api.channel === sourceChannel
            && this.liveToolAllowed(job, sourceConfig) && this.config.toolPermission !== 'read-only'
          const oboSend = channelType === 1 && !meta.deferredForm && config.botKind !== 'app'
            && config.ownerUid === job.sender && toolsAllowed && config.toolPermission !== 'read-only'
            && config.toolPermission !== 'text-only' && config.channelPolicy === 'allowlist'
            && (config.groups?.size || config.threads?.size) && config.oboSendContract === OBO_SEND_CONTRACT
            && decimalId(job.message_id) && channelSequence(job.message_seq)
            && this.api.createOboSender?.({ config: sourceConfig, origin: { ...job, ...route }, signal,
              verifiedContract: config.oboSendContract, isActive: oboActive,
              authorize: async active => {
                await this.liveToolAccess(job, active)
                await authorizeDelivery({ tool: true }, active)
                return !active.aborted && oboActive()
              },
              confirm: async (review, active) => {
                if (!oboActive()) throw new Error('octo_access_denied')
                const controller = new AbortController()
                state.oboReview = controller
                try {
                  const answer = await bridge.form({
                    title: '确认以你的 Octo 身份发送',
                    text: ['发送者：' + review.operatorUid, '目标（频道类型 / ID）：' + review.destination.channel_type
                      + ' / ' + review.destination.channel_id, '消息原文（JSON 字符串）：', JSON.stringify(review.text)].join('\n'),
                    inputs: [{ id: 'confirm', kind: 'toggle', label: '我已核对发送者、目标和完整正文', required: true }],
                    actions: [{ id: 'allow', label: '确认代发' }, { id: 'cancel', label: '取消' }],
                  }, { ...job, session_id: session.session_id }, sourceConfig, AbortSignal.any([active, controller.signal]),
                  waiting => progress.trace({ kind: waiting ? 'question-open' : 'question-closed' }), oboActive, { cardOnly: true })
                  const decision = answer.action === 'allow' && answer.values?.confirm === true ? 'allow' : 'cancel'
                  return { id: review.id, operatorUid: review.operatorUid, decision }
                } finally { if (state.oboReview === controller) state.oboReview = undefined }
              } })
          const run = async () => {
            if (job.directoryRecovery) await authorizeDelivery()
            if (rules && channelType === 5 && this.config.threadRuleMode !== config.threadRuleMode) {
              throw new Error('delivery_access_changed')
            }
            const turnStartedAt = Date.now()
            let ttftRecorded = false
            this.telemetry?.turnStarted?.()
            let turnOutcome = 'succeeded'
            try {
            return await host.run(session, input, async () => {
              if (!meta.deferredForm && this.store.sessionCreated(conversation, session.session_id) === false) {
                throw new Error('session_missing')
              }
              await this.attach?.(session.session_id, config.cwd)
            }, signal, rules,
            phase => {
              if (phase === 'reused') this.log('dsh_session_reused')
              else progress.stage(phase)
              if (phase === 'responding' && !ttftRecorded) {
                ttftRecorded = true
                this.telemetry?.recordTtft?.(Date.now() - turnStartedAt)
              }
              if (phase === 'approval') this.telemetry?.recordApprovalWait?.()
              if (phase === 'running') queueMicrotask(() => this.attemptSteering(activeWork))
            }, channelConfig.timeoutMs ?? config.timeoutMs, toolsAllowed,
            { attachments, order: inputOrder, authorCard, channelContext, taskContext: true, onTrace: trace => progress.trace(trace),
              onTurnSnapshot: snap => {
                if (snap?.truncated?.length) this.telemetry?.recordContextTruncation?.()
              },
              channelConfig, channelId: recipient, channelType, senderId: job.sender,
              ...((channelType !== 1 || toolsAllowed) && config.toolPermission !== 'text-only' && this.api.channel && { channelTools: {
                specs: [...operationSpecs.filter(availableOperation).map(spec => ({
                  name: 'octo_' + spec.name.replaceAll('.', '_'), description: spec.description, parameters: spec.parameters,
                })),
                  displayCardSpec, ...(voice ? [voice.spec] : []), ...(toolsAllowed ? [formToolSpec, ...deferredFormSpecs] : []),
                  ...(oboSend ? [OBO_SEND_TOOL] : [])],
                waitNames: toolsAllowed ? [formToolSpec.name, ...(oboSend ? [OBO_SEND_TOOL.name] : [])] : [],
                execute: (name, args, toolSignal, model) => {
                  if (name === OBO_SEND_TOOL.name && oboSend) return oboSend(args, toolSignal).then(result => {
                    const receipt = decimalId(result.message_id)
                    if (receipt) this.store.recordDelivery(job.seq, receipt)
                    return result
                  })
                  if (name === 'octo_form_publish') {
                    const detached = structuredClone(args)
                    const publish = () => publishDeferredForm({ config: sourceConfig, store: this.store, job,
                      session, conversation, profile, model, args: detached, signal: toolSignal,
                      authorize: async () => {
                        await this.liveToolAccess(job, toolSignal)
                        await authorizeDelivery({ tool: true }, toolSignal)
                        if (host.modelProfile?.() !== model?.policy) throw new Error('deferred_configuration_changed')
                      } })
                    const result = (this.deferredPublishing ?? Promise.resolve()).then(publish, publish)
                    this.deferredPublishing = result.catch(() => {})
                    return result
                  }
                  if (name === 'octo_form_manage') return manageDeferredForm({ store: this.store, job,
                    args: structuredClone(args), authorize: () => this.liveToolAccess(job, toolSignal) })
                  if (name === formToolSpec.name) return (async () => {
                    const current = await this.liveToolAccess(job, toolSignal)
                    const answer = await bridge.form(args, { ...job, session_id: session.session_id }, current, toolSignal,
                      waiting => progress.trace({ kind: waiting ? 'question-open' : 'question-closed' }), () => this.liveToolAllowed(job, current))
                    await this.liveToolAccess(job, toolSignal)
                    return answer
                  })()
                  if (name === voice?.spec.name) return (async () => {
                    if (!this.config.allowFiles || this.config.toolPermission === 'text-only'
                      || !await this.api.allowsMessage(this.config, job, toolSignal)) throw new Error('octo_access_denied')
                    return voice.execute(args, toolSignal)
                  })()
                  if (name === displayCardSpec.name) return (async () => {
                    const receipt = await sendDisplayCard({ api: this.api, route, args, signal: toolSignal,
                      authorize: active => authorizeDelivery({ tool: true }, active) })
                    this.store.recordDelivery(job.seq, receipt.messageId)
                    return receipt
                  })()
                  const operation = operationSpecs.find(spec => 'octo_' + spec.name.replaceAll('.', '_') === name)
                  if (!availableOperation(operation)) throw new Error('octo_operation_unavailable')
                  return (async () => {
                    const allowed = () => this.config === sourceConfig && this.api.channel === sourceChannel
                      && this.config.toolPermission !== 'text-only'
                      && (this.config.toolPermission !== 'read-only' || !operation.mutating)
                      && (!(operation.privateOnly || operation.requiresHostTools) || this.liveToolAllowed(job, sourceConfig))
                      && (!operation.requiresFiles || this.config.allowFiles && this.liveToolAllowed(job, sourceConfig))
                      && permitsRoute(this.config, job.sender, channelType, recipient)
                    const check = async () => {
                      toolSignal?.throwIfAborted()
                      if (!allowed() || !await this.api.allowsMessage(sourceConfig, job, toolSignal) || !allowed()) {
                        throw new Error('octo_access_denied')
                      }
                    }
                    await check()
                    const runtime = {
                      ...(operation.sharedTopicSend && channelType !== 1 && { authorizeSharedSend: () => !toolSignal?.aborted && allowed() }),
                      ...(operation.name.startsWith('cards.registry.') && {
                        registryActive: () => !toolSignal?.aborted && allowed(),
                        authorizeRegistry: async active => !active.aborted && allowed()
                          && await this.api.allowsMessage(sourceConfig, job, active) && !active.aborted && allowed(),
                      }),
                      ...(operation.name === 'messages.send_richtext' && {
                        richtextActive: () => !toolSignal?.aborted && allowed(),
                        authorizeRichtext: async active => !active.aborted && allowed()
                          && await this.api.allowsMessage(sourceConfig, job, active) && !active.aborted && allowed(),
                      }),
                      ...(operation.requiresFiles && { prepareFile: async (path, authorize, mediaSignal) => {
                        await check()
                        const file = await readDeliverable(config.cwd, path, mediaSignal)
                        return prepareAttachment(config, file, mediaSignal, { authorize: async () => {
                          await check()
                          await authorize()
                          mediaSignal.throwIfAborted()
                          if (!allowed()) throw new Error('octo_access_denied')
                        } })
                      } }) }
                    if (operation.requiresFiles) targetFileAttempted = true
                    const result = await sourceChannel.dispatch(route, job.sender, operation.name, args, toolSignal, runtime)
                    if (operation.mutating && operation.name.startsWith('members.')) {
                      this.memberCache?.delete(`${route.channel_type}:${route.channel_id}`)
                    }
                    const acknowledgedTarget = (operation.name.startsWith('messages.send_target')
                      || operation.name === 'cards.registry.send' || operation.name === 'messages.send_richtext')
                      && decimalId(result?.message_id)
                    if (acknowledgedTarget) {
                      this.store.recordDelivery(job.seq, acknowledgedTarget)
                      if (operation.requiresFiles) progress.trace({ kind: 'file-sent' })
                    }
                    try { await check() } catch (error) {
                      if (!acknowledgedTarget) throw error
                      return { ok: false, message_id: acknowledgedTarget, delivery_confirmed: true, access_changed: true,
                        partial: result.partial === true, retry_whole_delivery: false, requiresFinalSummary: true,
                        ...(operation.requiresFiles && { caption_status: result.caption_message_id ? 'confirmed'
                          : result.caption_status === 'unconfirmed' ? 'unconfirmed'
                            : result.caption_status === 'not_sent' ? 'not_sent' : 'not_requested' }) }
                    }
                    return result
                  })()
                }, guidance: mentionGuidance,
              } }),
              ...(toolsAllowed && { approval: { runId: String(job.seq), requester: job.sender },
                authorizeTools: () => this.liveToolAllowed(job, sourceConfig),
                onApprovalControl: revoke => { state.revokeApproval = revoke },
                onQuestion: async (questions, askSignal) => {
                  const current = await this.liveToolAccess(job, askSignal)
                  const answer = await bridge.ask(questions, { ...job, session_id: session.session_id }, current, askSignal,
                    waiting => progress.trace({ kind: waiting ? 'question-open' : 'question-closed' }), () => this.liveToolAllowed(job, current))
                  await this.liveToolAccess(job, askSignal)
                  return answer
                } }),
              ...(meta.deferredForm && { expectedModel: meta.deferredForm.model }),
              ...(toolsAllowed && config.allowFiles && { onDeliverables: files => { deliverables = files } }),
              ...(!meta.deferredForm && config.transport === 'websocket'
                && { onSteer: offer => { state.steerActive = offer ? { job, offer, merged, sessionId: session.session_id, profile: config.sessionProfile } : undefined } }) })
            } catch (err) {
              turnOutcome = err === OCTO_STOP ? 'stopped' : 'failed'
              throw err
            } finally {
              this.telemetry?.turnFinished?.(turnOutcome, Date.now() - turnStartedAt)
            }
          }
          try { reply = await run() }
          catch (error) {
            if (error?.message !== 'session_missing') throw error
            if (meta.deferredForm) throw new Error('deferred_session_unavailable')
            this.store.forgetSession(session.session_id)
            session = this.store.session(conversation)
            if (activeWork) activeWork.sessionId = session.session_id
            for (const seq of [job.seq, ...merged]) this.store.running(seq, session.session_id)
            reply = await run()
          }
          await authorizeDelivery()
          if (asksForFile(input) && !deliverables?.length && !targetFileAttempted) {
            const issue = !config.allowFiles ? 'files_disabled' : !toolsAllowed || config.toolPermission === 'text-only'
              ? 'file_tools_unavailable' : 'file_not_presented'
            this.store.review(job.seq, issue)
            for (const seq of merged) this.store.review(seq, issue)
            this.log(issue)
            const explanation = issue === 'files_disabled' ? '此账号尚未启用附件。'
              : issue === 'file_tools_unavailable' ? '本次会话没有工作区工具权限。请检查账号的工具使用范围和权限策略。'
                : 'DSH 没有交付可发送的文件。'
            const notified = await progress.finish('error', { detail: explanation })
            if (!notified && !signal.aborted) {
              try {
                await authorizeDelivery()
                await this.api.send(recipient, '文件未发送：' + explanation, signal, channelType)
              }
              catch { if (!signal.aborted) this.log('failure_notice_not_confirmed') }
            }
            return
          }
          if (authorCard) {
            card = authoredCard(reply)
            if (card) reply = card.fallback
          }
        }
        const bounded = boundedMarkdown(reply)
        if (!bounded) throw new Error('empty_reply')
        meta = meta.command || meta.cardAction ? meta : {
          ...(meta.deferredForm && { deferredForm: meta.deferredForm }),
          ...(meta.directoryRecovery && { directoryRecovery: meta.directoryRecovery }),
          ...(deliverables?.length && { deliverables }), ...(merged.length && { merged }), ...(card && { displayCard: card.form }),
        }
        meta.deliveryProfile = profile
        if (meta.deliverables?.length) meta.deliveryMediaProfile = mediaProfile
        this.store.ready(job.seq, bounded, meta)
        job = { ...job, reply: bounded }
      } catch (error) {
        if (signal.reason === OCTO_STOP) throw OCTO_STOP
        const code = error instanceof OctoError ? (error.status ? apiErrorCode(error) : error.code) : hostIssues.has(error?.message) ? error.message
          : error?.name === 'SessionAlreadyOwnedError' ? 'session_busy' : 'agent_run_not_confirmed'
        this.store.review(job.seq, code)
        for (const seq of merged) this.store.review(seq, code)
        this.log(code)
        const detail = failureDetails[code] ?? unknownFailure
        const notified = await progress?.finish('error', { detail })
        if (!signal.aborted && !notified && !job.ambient && config.progress !== undefined) {
          try {
            await authorizeDelivery()
            await this.api.send(recipient, 'DSH 已收到消息。' + detail, signal, channelType)
          }
          catch { if (!signal.aborted) this.log('failure_notice_not_confirmed') }
        }
        return
      }
    }
    return this.deliverReply({ job, meta, merged, config, route, channelType, recipient, signal, progress, authorizeDelivery })
  },
}
