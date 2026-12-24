import { setTimeout as delay } from 'node:timers/promises'
import { admit, channelSequence, decimalId, OctoError, permitsRoute } from '../octo.js'
import { parseCardAction, resolveCardAction } from '../octo-cards.js'
import { deferredMessage, flushDeferredFeedback } from '../deferred-forms.js'
import { OCTO_STOP } from '../im-controls.js'
import { webhookChatReceipt } from '../webhook-chat-command.js'
import { authorizedTools } from './commands.js'
import { deliveryProfile } from './delivery.js'

export const jobRoute = job => [job.channel_type, job.channel_id ?? job.sender]
export const routeKey = route => JSON.stringify(route)
export const messageRoute = message => [message.channelType, message.channelId ?? message.sender]

export const inboundMethods = {
  questionsFor(message) {
    return this.activeByRoute.get(routeKey(messageRoute(message)))?.questions ?? this.questions
  },

  acceptInbound(eventId, message, { historical = false, delayed = false, questionKey, appVerified = false } = {}) {
    if (message.webhookChat) {
      if (this.stopIntake) return false
      const first = this.store.rememberAnswer(eventId, message, null)
      const config = this.config
      const signal = this.intakeSignal
      const allowed = () => !!signal && !signal.aborted && !this.stopIntake && !this.paused && config === this.config
        && config.ownerUid === message.sender && config.groupCommands === 'safe'
        && permitsRoute(config, message.sender, message.channelType, message.channelId)
      if (first && !historical && !delayed && this.proposeWebhookChat && allowed()) {
        const work = Promise.resolve().then(async () => {
          if (!allowed()) return
          const outcome = await this.proposeWebhookChat(message, signal)
          if (outcome?.status === 'pending' && allowed()) {
            await this.api.send(message.channelId, webhookChatReceipt, signal, message.channelType)
          }
        }).catch(() => this.log('webhook_chat_receipt_unconfirmed'))
          .finally(() => this.stopControls.delete(work))
        this.stopControls.add(work)
      }
      return true
    }
    if (message.command === 'stop') {
      if (this.stopIntake) return false
      if (this.store.rememberAnswer(eventId, message, null) && !historical && !delayed) this.handleStop(message)
      return true
    }
    if (this.config.botKind === 'app' && !appVerified) {
      if (!channelSequence(message.messageSeq)) return this.store.add(eventId, message)
      const capturedQuestion = questionKey ?? this.questionsFor(message).match(message, { textOnly: true })?.key ?? null
      this.store.stageInbox(eventId, message, !historical, capturedQuestion)
      const config = this.config
      const work = async () => {
        try {
          if (config !== this.config || this.stopIntake) return false
          const allowed = await this.api.allowsMessage(config, { message_id: message.messageId,
            sender: message.sender, channel_id: message.channelId, channel_type: message.channelType }, this.intakeSignal)
          if (config !== this.config || this.stopIntake) return false
          if (allowed) this.acceptInbound(eventId, message, { historical, delayed, questionKey: capturedQuestion, appVerified: true })
          else this.store.rememberAnswer(eventId, message, null)
          this.store.removeStagedInbox(message.messageId)
          return true
        } catch {
          this.log('app_intake_access_unconfirmed')
          this.store.blockInboxRoute({ channel_type: message.channelType, channel_id: message.channelId })
          return false
        }
      }
      const key = routeKey(messageRoute(message))
      const request = (this.appIntakes.get(key) ?? Promise.resolve()).then(work, work).finally(() => {
        if (this.appIntakes.get(key) === request) this.appIntakes.delete(key)
      })
      this.appIntakes.set(key, request)
      return request
    }
    const bridge = this.questionsFor(message)
    const question = !historical && !message.attachment && !message.attachments?.length && !message.command && message.text.trim()
      && bridge.match(message, { textOnly: true })
    if (question && (!delayed && !appVerified || question.key === questionKey) && this.config.toolPermission !== 'text-only'
      && permitsRoute(this.config, message.sender, message.channelType, message.channelId)
      && authorizedTools(this.config, { sender: message.sender, channel_type: message.channelType })) {
      if (this.store.rememberAnswer(eventId, message, question.sessionId)) bridge.text(question, message.text)
      return true
    }
    if (this.stopIntake) return false
    const inserted = this.store.add(eventId, message)
    const key = routeKey(messageRoute(message))
    const lane = this.activeByRoute.get(key)
    const active = lane?.job ?? this.steerActive?.job ?? this.currentJob
    if (inserted.changes && !historical && !delayed && !this.paused && this.config.sendMode === 'steer'
      && !message.command && !message.parts && !message.attachment && !message.attachments?.length && !message.quoteId
      && message.text.trim()) {
      const config = this.config
      const register = () => {
        if (this.config !== config || this.paused || this.stopIntake) return
        const sameTurn = active && active.sender === message.sender && routeKey(jobRoute(active)) === key
          && (!lane || this.activeByRoute.get(key) === lane)
        if (config.transport === 'websocket') {
          if (this.followups.size >= 512) this.followups.delete(this.followups.keys().next().value)
          this.followups.set(message.messageId, { anchor: sameTurn ? active.seq : undefined })
        }
        if (sameTurn) {
          if (!lane && this.steering.size < 32) this.steering.add(message.messageId)
          const state = lane ?? this
          state.oboReview?.abort()
          this.attemptSteering(lane)
        }
      }
      if (!message.ambient) register()
      else if (this.intakeSignal && !this.intakeSignal.aborted && this.ambientChecks.size < 8) {
        const signal = AbortSignal.any([this.intakeSignal, AbortSignal.timeout(5000)])
        const check = Promise.resolve().then(async () => {
          const [channel_type, channel_id] = messageRoute(message)
          if (await this.api.allowsMessage(config, { sender: message.sender, channel_type, channel_id, ambient: true,
            message_id: message.messageId }, signal) && !signal.aborted) register()
        }).catch(() => {}).finally(() => this.ambientChecks.delete(check))
        this.ambientChecks.add(check)
      }
    }
    return true
  },

  sessionRemoved(sessionId) {
    for (const active of this.activeByRoute.values()) {
      if ((active.sessionId ?? active.job.session_id) !== sessionId || active.controller.signal.aborted) continue
      active.deleted = true
      for (const seq of [active.job.seq, ...active.merged]) this.store.discard(seq, 'session_missing', 'review')
      active.controller.abort(OCTO_STOP)
    }
  },

  async ackCardEvent(id, signal) {
    if (!this.store.queueCardAck(id)) return
    signal.throwIfAborted()
    await this.api.ack(id, signal)
    this.store.cardAcked(id)
  },

  async flushCardAcks(signal) {
    for (const id of this.store.pendingCardAcks()) await this.ackCardEvent(id, signal)
  },

  async deferredAccess(binding, signal, resume = false) {
    const config = this.config
    const job = { sender: binding.operatorUid, ...binding.route, message_id: binding.messageId, deferredForm: true }
    if (resume && (deliveryProfile(config, job) !== binding.deferred.profile
      || !binding.deferred.model?.policy || this.host.modelProfile?.() !== binding.deferred.model.policy)) throw new Error('deferred_configuration_changed')
    await this.liveToolAccess(job, signal)
    if (config !== this.config) throw new Error('deferred_configuration_changed')
    if (resume && (!this.store.boundSession(binding.deferred.conversation, binding.deferred.sessionId)
      || this.isArchived?.(binding.deferred.sessionId)
      || await this.host.exists?.(binding.deferred.sessionId, signal) === false)) throw new Error('deferred_session_unavailable')
    if (config !== this.config) throw new Error('deferred_configuration_changed')
  },

  async acceptDeferred(binding, selection, signal) {
    const empty = { messageId: 'card_action:' + selection.eventId, sender: selection.operatorUid,
      channelId: selection.route.channel_id, channelType: selection.route.channel_type, text: '' }
    let issue = selection.invalidInputs ? 'invalid' : undefined
    if (!issue) {
      try { await this.deferredAccess(binding, signal, true) }
      catch (error) {
        signal.throwIfAborted()
        if (error instanceof OctoError && ![401, 403, 404].includes(error.status)) throw error
        if (error?.code && !['api_permission_denied', 'api_authentication_failed', 'api_not_found',
          'message_unavailable', 'message_outside_channel', 'account_configuration_changed'].includes(error.code)) throw error
        if (!(error instanceof OctoError) && !error?.code && !['octo_access_denied',
          'deferred_configuration_changed', 'deferred_session_unavailable'].includes(error?.message)) throw error
        issue = 'unavailable'
      }
    }
    const recorded = issue ? this.store.rejectDeferredCard(selection, empty, issue, issue === 'invalid'
      ? '本次表单答案格式无效，未触发任务。请重新请求一张表单。'
      : '表单的原会话、账号配置或访问权限已不可用，答案未触发任务。请重新发起。')
      : this.store.claimDeferredCard(selection, deferredMessage(binding, selection))
    if (!recorded) {
      this.store.expireDeferredCards(Date.now())
      this.store.acknowledgeDeferredEvent(selection, empty)
    }
    await this.ackCardEvent(selection.eventId, signal)
  },

  async deferredFeedback(signal) {
    if (!this.store.deferredFeedback || Date.now() < (this.deferredFeedbackAt ?? 0)) return
    this.deferredFeedbackAt = Date.now() + 30000
    await flushDeferredFeedback({ api: this.api, store: this.store, signal, log: this.log,
      authorize: binding => this.deferredAccess(binding, signal) })
  },

  async ingest(signal, cardsOnly = false) {
    await this.flushCardAcks(signal)
    if (cardsOnly === 'recover') this.store.activateEventRecovery()
    const recovery = cardsOnly === 'recover' ? this.store.eventRecovery() : undefined
    if (recovery) {
      for (const id of this.store.pendingMessageEventAcks()) {
        await this.ackMessageEvent(id, signal)
      }
      if (!this.eventRecoveryStarted) {
        this.cursor = recovery.ready ? '0' : recovery.bootstrapCursor
        this.eventRecoveryStarted = true
        this.eventRescanAt = Date.now() + 60000
        this.eventBootstrapPages = 0
      }
    }
    if (recovery?.ready && !this.eventRevisit && Date.now() >= this.eventRescanAt) {
      this.eventRevisit = { cursor: '0', upper: this.cursor }
      this.eventRevisitTurn = true
    }
    const revisit = recovery?.ready && this.eventRevisitTurn ? this.eventRevisit : undefined
    if (this.eventRevisit) this.eventRevisitTurn = !revisit
    const events = await this.api.events(signal, revisit?.cursor ?? this.cursor, recovery ? { wait: 0 } : undefined)
    const ordered = events.slice().sort((a, b) => {
      const aa = BigInt(decimalId(a?.event_id) ?? 0), bb = BigInt(decimalId(b?.event_id) ?? 0)
      return aa < bb ? -1 : aa > bb ? 1 : 0
    })
    for (const event of ordered) {
      signal.throwIfAborted()
      const id = decimalId(event?.event_id)
      if (!id) throw new OctoError('invalid_event_id')
      if (revisit && BigInt(id) > BigInt(revisit.upper)) { revisit.cursor = revisit.upper; break }
      if (BigInt(id) <= BigInt(revisit?.cursor ?? this.cursor)) continue
      const action = parseCardAction(event)
      if (action) {
        const binding = this.store.cardBinding(action.messageId) ?? this.store.deferredCard?.(action.messageId)
        const terminalForm = binding?.deferred && (binding.deferred.state !== 'pending' || binding.expiresAt <= Date.now())
        const selection = resolveCardAction(event, binding, this.config,
          terminalForm ? Math.min(Date.now(), binding.expiresAt - 1) : Date.now(),
          { reportInvalidInputs: !!binding?.questionKey || !!binding?.deferred })
        if (selection && terminalForm) {
          this.store.expireDeferredCards(Date.now())
          this.store.acknowledgeDeferredEvent(selection, {
            messageId: 'card_action:' + selection.eventId, sender: selection.operatorUid,
            channelId: selection.route.channel_id, channelType: selection.route.channel_type, text: '',
          })
          await this.ackCardEvent(id, signal)
        } else if (selection && binding.deferred) {
          await this.acceptDeferred(binding, selection, signal)
          this.deferredFeedbackAt = 0
        } else if (selection && permitsRoute(this.config, selection.operatorUid, selection.route.channel_type, selection.route.channel_id)) {
          const message = {
            messageId: 'card_action:' + id, sender: selection.operatorUid, channelId: selection.route.channel_id,
            channelType: selection.route.channel_type, text: '', cardAction: { selection: selection.selection,
              ...(this.config.botKind === 'app' && { sourceMessageId: action.messageId }) },
          }
          if (this.config.botKind === 'app' && !await this.api.allowsMessage(this.config, {
            sender: selection.operatorUid, ...selection.route, message_id: action.messageId,
          }, signal)) {
            this.store.rememberAnswer(id, message, null)
            await this.ackCardEvent(id, signal)
            this.cursor = id
            continue
          }
          if (binding.questionKey) {
            const bridge = this.questionsFor(message)
            const pending = bridge.match(message)
            if (pending?.key === binding.questionKey && this.config.toolPermission !== 'text-only'
              && authorizedTools(this.config, { sender: message.sender, channel_type: message.channelType })) {
              if (this.store.claimCard(selection, message, pending.sessionId ?? null)) {
                if (selection.invalidInputs) await bridge.rejectCard(pending)
                else bridge.card(pending, binding.questionKey, selection.selection, selection)
              }
            } else if (this.store.claimCard(selection, message, null)) {
              await this.questions.closeCard(binding, '这次提问的等待已结束，答案未交给 DSH。请重新发起提问。', signal)
            }
          } else this.store.claimCard(selection, message)
          await this.ackCardEvent(id, signal)
        } else if (this.store.hasEvent(id)) await this.ackCardEvent(id, signal)
      } else if (recovery?.ready && !this.stopIntake) {
        const message = admit(event, this.config)
        if (message) {
          const timestamp = event.message.timestamp
          const known = this.store.inboxRoute(message.channelType, message.channelId)
          if ((!known || known.since_ms > 0 && message.messageSeq <= known.floor_seq
            || known.directory_all === 1 || message.messageSeq <= known.prefix_until_seq)
            && channelSequence(message.messageSeq) && this.inbox.enabled
            && Number.isSafeInteger(timestamp) && timestamp * 1000 > recovery.startedAt
            && timestamp * 1000 <= Date.now() + 300000) {
            this.store.seedInboxEvent(id, message)
          }
          if (this.store.queueMessageEventAck(id, message.messageId)) {
            await this.ackMessageEvent(id, signal)
          }
        }
      } else if (!cardsOnly) {
        const message = admit(event, this.config)
        if (message && !this.stopIntake) this.inbox.receive(id, message)
        await this.api.ack(id, signal)
      }
      if (revisit) revisit.cursor = id
      else this.cursor = id
      if (recovery && !recovery.ready) this.store.advanceEventBootstrap(id)
    }
    if (recovery) {
      if (!recovery.ready && (!events.length || ++this.eventBootstrapPages >= 20)) {
        this.store.finishEventBootstrap()
        this.cursor = '0'
        this.eventRescanAt = Date.now() + 60000
      } else if (revisit && (!events.length || BigInt(revisit.cursor) >= BigInt(revisit.upper))) {
        this.eventRevisit = undefined
        this.eventRescanAt = Date.now() + 60000
      }
      this.store.eventRecoveryFailed(false)
      if (events.length) await delay(250, undefined, { signal })
    }
  },

  async ackMessageEvent(id, signal) {
    if (!this.store.messageEventAckDue(id)) return
    try {
      await this.api.ack(id, signal)
      this.store.messageEventAcked(id)
    } catch (error) {
      signal.throwIfAborted()
      this.store.messageEventAckFailed(id)
      this.log('octo_message_ack_retry')
    }
  },

  attemptSteering(lane) {
    const state = lane ?? this
    const active = state.steerActive
    if (!active || this.paused || this.config.sendMode !== 'steer' || state.questions.current
      || this.config.sessionProfile !== active.profile
      || lane && (lane.config !== this.config || lane.controller.signal.aborted || this.activeByRoute.get(lane.key) !== lane)
      || !permitsRoute(this.config, active.job.sender, ...jobRoute(active.job))) return
    for (let i = 0; i < 4; i++) {
      const next = this.store.steerCandidate(active.job)
      if (!next || next.sender !== active.job.sender || next.metadata || !next.input
        || !(lane ? this.followups.get(next.message_id)?.anchor === lane.job.seq : this.steering.has(next.message_id))) return
      let reserved = false
      const accepted = active.offer(next.input, () => {
        this.store.running(next.seq, active.sessionId)
        active.merged.push(next.seq)
        this.followups.delete(next.message_id)
        this.steering.delete(next.message_id)
        reserved = true
      })
      if (!reserved || accepted === false) return
    }
  },
}
