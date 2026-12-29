/**
 * Full turn execution orchestrator wiring:
 *   - RuntimeDb (SQLite job & session state)
 *   - OctoClient (tiered cache, live admission, messaging, progress cards, voice)
 *   - ChannelApi (declarative scoped tools)
 *   - DshHost (native sessions, compaction, STT fallback, turn isolation)
 *   - WafFallbackState (compact -> display -> typing, never on official JSON 403)
 *   - QuestionBridge (synchronous interactive questions, no deferred forms/OBO)
 *   - AccountTelemetry (rolling 24h KPIs including turnsTotal & wafBlocks)
 */
import { randomUUID } from 'node:crypto'
import type {
  AccountRecord,
  ChannelType,
  OctoCardHealth,
  ProgressDetail,
  SlashCommand,
} from '../contracts/index.ts'
import {
  DshTurnFSM,
  INTERACTIVE_CARD_TTL_MS,
  InteractiveCardError,
  PROGRESS_LABELS,
  ProgressFrameDeduper,
  WafFallbackState,
  boundedMarkdown,
  buildReceiptCardFrame,
  buildRichTextPayload,
  composeRichMediaPlan,
  conversationKey,
  createInteractiveCard,
  finalMentions,
  parseCardAction,
  parseSafeCommand,
  permitsRoute,
  progressToolLabel,
  renderProgressFrame,
  resolveCardAction,
  resolveChannelConfig,
  supportsInteractiveProfile,
  textSegments,
  unwrapOctoCardReply,
  validateChannelOverride,
  type InteractiveCardBinding,
  type InteractiveCardForm,
  type InteractiveInputSpec,
  type ProgressPhase,
  type ProgressTimelineEntry,
  type ProgressTiming,
  type WafErrorLike,
} from '../core/index.ts'
import type { ChannelApi } from '../infra/channel-api/index.ts'
import {
  QuestionBridge,
  readDeliverable,
  type DshHost,
  type DshRunExtras,
  type OrderPart,
  type QuestionCardBinding,
} from '../infra/dsh/index.ts'
import {
  OctoError,
  downloadAttachment,
  isWafBlocked,
  officialApiErrorCode,
  prepareAttachment,
  type NormalizedAttachment,
  type OctoBotConfig,
  type OctoClient,
  type RuleDocument,
} from '../infra/octo/index.ts'
import type { JobRow, RuntimeDb } from '../infra/sqlite/index.ts'
import type { AccountTelemetry } from './telemetry.ts'

export interface TurnRunnerOptions {
  readonly accountId: string
  readonly getAccount: () => AccountRecord
  readonly getBotConfig: () => OctoBotConfig
  readonly getApiBase: () => string
  readonly getToken: () => string
  readonly store: RuntimeDb
  readonly api: OctoClient
  readonly channelApi: ChannelApi
  readonly dsh: DshHost
  readonly telemetry: AccountTelemetry
  readonly ownerUid?: string
  readonly fetchImpl?: typeof fetch
  readonly onCardOpened?: (messageId: string, kind?: 'progress' | 'interactive') => void
  readonly onCardClosed?: (messageId: string) => void
  readonly onMetricsChanged?: () => void
  readonly onConversationChanged?: (sessionId: string, route: { channelType: ChannelType; channelId: string; name?: string; state: string }) => void
  readonly onReviewChanged?: (reviewCount: number) => void
  readonly now?: () => number
  readonly log?: (event: string) => void
}

interface ParsedJobMetadata {
  readonly delivery?: 'text-v1'
  readonly command?: SlashCommand
  readonly commandArg?: string
  readonly quoteId?: string
  readonly attachments?: readonly NormalizedAttachment[]
  readonly parts?: readonly Record<string, unknown>[]
  readonly directoryRecovery?: unknown
}

interface QuestionTextInput {
  readonly sender: string
  readonly channelId: string
  readonly channelType: number
  readonly text: string
  readonly command?: string
}

interface CardHandoff {
  readonly session: string
  readonly sender: string
  readonly messageId: string
  readonly seq: number
  readonly previous: readonly ProgressTiming[]
  readonly expires: number
}

interface LaneProgress {
  offer?: (seq: number) => boolean
  merged?: number[]
  steerUnconfirmed?: boolean
  readonly controller: AbortController
  readonly pending: number[]
  count: number
  readonly waitMs: number
  previous?: readonly ProgressTiming[]
  completed?: ProgressTiming
}

interface ProgressCard {
  editing?: boolean
  terminal?: boolean
  messageId?: string
  seq: number
  deduper?: ProgressFrameDeduper
  lastEditMs: number
  lane: LaneProgress
}

function progressThrottled(lastEditMs: number, nowMs: number): boolean {
  return lastEditMs > 0 && nowMs - lastEditMs < 1200
}

function jobWithRoute(job: JobRow) {
  return {
    sender: job.sender,
    channel_type: job.channel_type,
    channel_id: job.channel_id ?? job.sender,
    ambient: job.ambient === 1,
    message_id: job.message_id,
  }
}

function parseJobMetadata(raw: string | null): ParsedJobMetadata {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as ParsedJobMetadata
  } catch {
    return {}
  }
}

function toWafErrorLike(error: unknown): WafErrorLike {
  if (!error || typeof error !== 'object') return {}
  const status = 'status' in error && typeof (error as { status?: unknown }).status === 'number'
    ? (error as { status: number }).status
    : undefined
  const officialCode = officialApiErrorCode(error)
  return {
    ...(status !== undefined ? { status } : {}),
    ...(officialCode !== undefined ? { officialCode, isOfficial: true } : {}),
    wafBlocked: isWafBlocked(error),
  }
}

const SAFE_COMMAND_HELP = [
  '可用指令：',
  '- `/help` — 查看帮助与使用说明',
  '- `/status` — 查看当前机器人状态与今日统计',
  '- `/new` — 开启全新的干净对话（不带旧上下文）',
  '- `/stop` — 立即停止当前对话中正在运行的任务',
  '- `/compact` — 压缩当前对话上下文以节省空间',
  '- `/rules` — 查看当前频道生效的规则摘要',
  '- `/tools` — 查看当前权限与能力范围',
  '- `/model [provider/model|reset]` — 查看或切换当前对话的模型',
  '',
  '提示：直接发送文件、图片或语音给我即可处理；让我发送文件时，我会把文件附在回复下方送达。',
].join('\n')

function friendlyTurnError(issue: string): string {
  const code = issue.split(':')[0]?.trim() ?? ''
  switch (code) {
    case 'session_timeout':
      return '本次任务超时已自动结束，可以缩小范围或直接重试。'
    case 'missing_host_model':
      return '当前尚未配置可用模型，请先在工作台设置模型后再试。'
    case 'session_busy':
      return '当前对话正在处理上一条消息，请稍候再试或发送 /stop。'
    case 'file_too_large':
      return '文件超过大小限制，无法直接发送到会话中。'
    case 'dsh_attachment_rejected':
      return '附件格式或大小未通过校验，请换一个文件重试。'
    case 'no_confirmed_final_text':
      return '模型本次没有返回有效回复，可以重新发送一次。'
    case 'send_unconfirmed':
      return '回复发送状态未确认，已在工作台留档供核查。'
    case 'model_configuration_changed':
      return '模型配置已变更，请重新发送消息继续。'
    default:
      return PROGRESS_LABELS.error
  }
}

// Only a failed multipart send needs to carry a partial receipt through the
// command, recovered-text and normal reply paths. Never re-send those parts.
class PartialTextSendError extends Error {
  readonly confirmedId: string

  constructor(confirmedId: string, cause: unknown) {
    super('send_partial', { cause })
    this.confirmedId = confirmedId
  }
}

function withDeliveryNotice(text: string, notice?: string): string {
  if (!notice) return text
  return `${boundedMarkdown(text, 14_400 - notice.length - 2)}\n\n${notice}`
}

export class TurnRunner {
  readonly accountId: string
  readonly #getAccount: () => AccountRecord
  readonly #getBotConfig: () => OctoBotConfig
  readonly #getApiBase: () => string
  readonly #getToken: () => string
  readonly #store: RuntimeDb
  readonly #api: OctoClient
  readonly #channelApi: ChannelApi
  readonly #dsh: DshHost
  readonly #telemetry: AccountTelemetry
  readonly #ownerUid: string | undefined
  readonly #fetchImpl: typeof fetch | undefined
  readonly #onCardOpened: TurnRunnerOptions['onCardOpened']
  readonly #onCardClosed: ((messageId: string) => void) | undefined
  readonly #onMetricsChanged: (() => void) | undefined
  readonly #onConversationChanged: TurnRunnerOptions['onConversationChanged']
  readonly #onReviewChanged: ((reviewCount: number) => void) | undefined
  readonly #now: () => number
  readonly #log: (event: string) => void

  readonly wafState = new WafFallbackState('compact')
  readonly questions: QuestionBridge
  readonly #active = new Map<string, LaneProgress>()
  // One opportunistic handoff per bot. A miss simply starts an independent card.
  #nextCard?: { route: string; pending: number[]; count: number; card: CardHandoff }

  notifyQueued(type: ChannelType, id: string, seq: number): void {
    const lane = this.#active.get(`${type}:${id}`)
    if (!lane || lane.controller.signal.aborted) return
    if (!lane.count && lane.offer?.(seq)) return
    if (type === 1 || lane.offer) this.#trackQueued(lane, seq)
  }

  #trackQueued(lane: LaneProgress, seq: number): void {
    lane.count++
    if (lane.pending.length < 2) lane.pending.push(seq)
  }

  // Both WebSocket and recovery call notifyQueued only after durable insertion.
  // Serialize admission checks so a slow lookup cannot reorder native inputs.
  #steering(
    lane: LaneProgress,
    parent: JobRow,
    sessionId: string,
    signal: AbortSignal,
    eligible: () => boolean,
  ): NonNullable<DshRunExtras['onSteer']> {
    return submit => {
      if (!submit) {
        lane.offer = undefined
        return
      }
      let last = parent.route_order
      let offered = 0
      let tail = Promise.resolve()
      let blocked = false
      const active = () => lane.offer === offer && !signal.aborted && !blocked && eligible()
      const inject = async (seq: number): Promise<boolean> => {
        if (!active()) return false
        const next = this.#store.getJob(seq)
        if (!next || next.state !== 'queued' || next.sender !== parent.sender || next.ambient
          || next.channel_type !== parent.channel_type || (next.channel_id ?? next.sender) !== (parent.channel_id ?? parent.sender)
          || next.route_order < last || (next.message_seq != null && next.route_order === last)
          || !next.input.trim() || next.input.trimStart().startsWith('/')) return false
        // Only a plain user message can be represented by agent.steer(text).
        if (next.metadata && next.metadata !== '{}') return false
        const allowed = await this.#api.allowsMessage(this.#getBotConfig(), jobWithRoute(next), signal)
        if (!allowed || !active()) return false
        let reserved = false
        const accepted = submit(next.input, () => {
          if (!active() || !this.#store.reserveSteer(seq, parent.seq, sessionId)) throw new Error('steer_not_queued')
          lane.merged ??= []
          lane.merged.push(seq)
          lane.steerUnconfirmed = true
          reserved = true
        })
        if (!reserved) return false
        last = next.route_order
        // Once reserved, uncertainty belongs to the parent turn's review path.
        if (!accepted) {
          blocked = true
          return true
        }
        lane.steerUnconfirmed = false
        void this.#api.readReceipt({ channel_type: next.channel_type, channel_id: next.channel_id ?? next.sender },
          next.message_id, signal).catch(() => {})
        return true
      }
      const offer = (seq: number): boolean => {
        if (!active() || offered >= 4) return false
        offered++
        tail = tail.then(async () => {
          try {
            if (await inject(seq)) return
          } catch {
            // No reservation means the durable queued row is still authoritative.
          }
          blocked = true
          if (!lane.merged?.includes(seq)) this.#trackQueued(lane, seq)
        })
        return true
      }
      lane.offer = offer
    }
  }

  constructor(options: TurnRunnerOptions) {
    this.accountId = options.accountId
    this.#getAccount = options.getAccount
    this.#getBotConfig = options.getBotConfig
    this.#getApiBase = options.getApiBase
    this.#getToken = options.getToken
    this.#store = options.store
    this.#api = options.api
    this.#channelApi = options.channelApi
    this.#dsh = options.dsh
    this.#telemetry = options.telemetry
    this.#ownerUid = options.ownerUid
    this.#fetchImpl = options.fetchImpl
    this.#onCardOpened = options.onCardOpened
    this.#onCardClosed = options.onCardClosed
    this.#onMetricsChanged = options.onMetricsChanged
    this.#onConversationChanged = options.onConversationChanged
    this.#onReviewChanged = options.onReviewChanged
    this.#now = options.now ?? Date.now
    this.#log = options.log ?? (() => {})

    const makeAccountScope = (): string => {
      const acc = this.#getAccount()
      return JSON.stringify([this.#getApiBase().replace(/\/+$/, ''), acc.spaceId, acc.botUid])
    }

    this.questions = new QuestionBridge({
      api: {
        send: (channelId, text, signal, channelType, replyToId) =>
          this.#api.send(channelId, text, signal, channelType as ChannelType, replyToId),
        editProgress: async (route, messageId, frame, _key, final, signal) => {
          const receipt = buildReceiptCardFrame(frame.title, frame.text, final ? 'Good' : 'Default')
          try {
            await this.#api.editProgress(
              { channel_id: route.channel_id, channel_type: route.channel_type as ChannelType },
              messageId,
              receipt as unknown as Record<string, unknown>,
              1,
              false,
              signal,
            )
          } catch (error) {
            const code = officialApiErrorCode(error)
            if (isWafBlocked(error) || code === 'err.server.bot_api.card_disabled' || code === 'err.server.bot_api.card_invalid') {
              this.recordCardError(error)
              throw new InteractiveCardError('card_profile_unavailable')
            }
            throw error
          }
        },
      },
      sendCard: async (route, rawCard, signal, authorize) => {
        if (!this.wafState.canSendCard()) {
          throw new InteractiveCardError('card_profile_unavailable', true)
        }
        const form = rawCard as unknown as InteractiveCardForm
        let profile: Record<string, unknown> | undefined
        try {
          profile = await this.#api.cardProfile(signal) as Record<string, unknown>
        } catch (err) {
          this.recordCardError(err)
          const status = (err as { status?: number })?.status
          if (status === 401 || status === 429 || (status === 403 && !isWafBlocked(err))) throw err
          // The profile is read-only, so there cannot be an uncertain card send.
          throw new InteractiveCardError('card_profile_unavailable')
        }
        const limitsObj = profile?.['limits'] && typeof profile['limits'] === 'object'
          ? (profile['limits'] as Record<string, unknown>)
          : undefined
        const maxInputTextBytes = typeof limitsObj?.['max_input_text_bytes'] === 'number' && Number.isSafeInteger(limitsObj['max_input_text_bytes'])
          ? Math.min(limitsObj['max_input_text_bytes'], 4000)
          : 4000
        const maxInputsBytes = typeof limitsObj?.['max_inputs_bytes'] === 'number' && Number.isSafeInteger(limitsObj['max_inputs_bytes'])
          ? Math.min(limitsObj['max_inputs_bytes'], 16 * 1024)
          : 16 * 1024

        let activeForm = form
        const cardOptions = { maxInputTextBytes, serverProfile: profile }
        let built = createInteractiveCard(activeForm, cardOptions)
        if (!supportsInteractiveProfile(profile, built.payload) && Array.isArray(form.inputs) && form.inputs.length > 1) {
          // Graceful downgrade: if Input.Text is not advertised, keep the interactive choice buttons.
          const choiceOnly = form.inputs.filter((spec) => spec.kind === 'choice')
          if (choiceOnly.length > 0) {
            activeForm = { ...form, inputs: choiceOnly }
            built = createInteractiveCard(activeForm, cardOptions)
          }
        }
        if (!supportsInteractiveProfile(profile, built.payload)) {
          throw new InteractiveCardError('card_profile_unavailable', true)
        }
        if (authorize() !== true) throw new InteractiveCardError('octo_access_denied', false)

        const { type: _type, ...frame } = built.payload
        const messageId = await this.#api.progressCard(
          { channel_id: route.channel_id, channel_type: route.channel_type as ChannelType },
          frame as unknown as Record<string, unknown>,
          signal,
        )
        const acc = this.#getAccount()
        const binding: QuestionCardBinding = {
          messageId,
          route: { channel_id: route.channel_id, channel_type: route.channel_type },
          accountScope: makeAccountScope(),
          spaceId: acc.spaceId,
          operatorUid: route.operatorUid,
          cardNonce: built.nonce,
          actionIds: activeForm.actions.map((a) => a.id),
          choice: activeForm.choice
            ? {
                id: activeForm.choice.id,
                values: activeForm.choice.options.map((o) => o.value),
                multi: activeForm.choice.multi === true,
                required: activeForm.choice.required !== false,
              }
            : null,
          ...(activeForm.inputs ? { inputSpecs: activeForm.inputs as unknown as readonly Record<string, unknown>[] } : {}),
          inputLimits: { max_input_text_bytes: maxInputTextBytes, max_inputs_bytes: maxInputsBytes },
          expiresAt: this.#now() + INTERACTIVE_CARD_TTL_MS,
        }
        return { binding }
      },
      store: {
        // Only this live DSH wait can accept its callback. A restart cannot
        // restore that promise, so do not persist another copy of its nonce.
        bindCard: (binding) => this.#onCardOpened?.(binding.messageId),
        finishQuestionCard: (messageId) => this.#onCardClosed?.(messageId),
      },
      log: this.#log,
    })
  }

  #matchQuestionText(input: QuestionTextInput) {
    if (input.command === 'stop') return undefined
    const pending = this.questions.match(input)
    if (!pending) return undefined
    const config = this.#getBotConfig()
    return permitsRoute(
      { ...config, botKind: config.botKind ?? this.#getAccount().botKind },
      input.sender, input.channelType, input.channelId,
    ) ? pending : undefined
  }

  /** Only the successful inbox transaction may consume this exact question. */
  prepareQuestionText(input: QuestionTextInput): (() => void) | undefined {
    const pending = this.#matchQuestionText(input)
    if (!pending) return undefined
    const { text } = input
    let consumed = false
    return () => {
      if (consumed) return
      consumed = true
      if (this.#matchQuestionText(input) === pending) this.questions.text(pending, text)
    }
  }

  tryAnswerQuestionText(input: QuestionTextInput): boolean {
    const pending = this.#matchQuestionText(input)
    return pending ? this.questions.text(pending, input.text) : false
  }

  /**
   * Route an Octo `card_action` event into the active interactive question/approval card.
   */
  async handleCardEvent(rawEvent: unknown, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false
    const action = parseCardAction(rawEvent)
    if (!action) return false
    const pending = this.questions.match({
      sender: action.operatorUid,
      channelId: action.channelId,
      channelType: action.channelType,
    })
    const binding = pending?.binding
    if (!pending || !binding || binding.questionKey !== pending.key || !binding.cardNonce || !binding.accountScope || !binding.operatorUid || !binding.actionIds || !binding.expiresAt) {
      return false
    }
    const account = this.#getAccount()
    const botConfig = this.#getBotConfig()
    const resolved = resolveCardAction(
      rawEvent,
      {
        accountScope: binding.accountScope,
        spaceId: binding.spaceId ?? null,
        messageId: binding.messageId,
        route: {
          channel_id: binding.route.channel_id,
          channel_type: binding.route.channel_type as ChannelType,
        },
        operatorUid: binding.operatorUid,
        cardNonce: binding.cardNonce,
        actionIds: binding.actionIds,
        choice: binding.choice ?? null,
        ...(binding.inputSpecs ? { inputSpecs: binding.inputSpecs as unknown as readonly InteractiveInputSpec[] } : {}),
        ...(binding.inputLimits ? { inputLimits: binding.inputLimits } : {}),
        expiresAt: binding.expiresAt,
        ...(binding.questionKey ? { questionKey: binding.questionKey } : {}),
        ...(binding.questionTitle ? { questionTitle: binding.questionTitle } : {}),
      } satisfies InteractiveCardBinding,
      {
        accountScope: JSON.stringify([this.#getApiBase().replace(/\/+$/, ''), account.spaceId, account.botUid]),
        botKind: account.botKind,
        spaceId: account.spaceId,
      },
      this.#now(),
      { reportInvalidInputs: true },
    )
    if (!resolved) return false
    if (!permitsRoute({ ...botConfig, botKind: botConfig.botKind ?? account.botKind }, resolved.operatorUid, resolved.route.channel_type, resolved.route.channel_id)) {
      return false
    }

    if (resolved.invalidInputs) {
      await this.questions.rejectCard(pending)
      return true
    }
    return this.questions.card(pending, binding.questionKey, resolved.selection, {
      actionId: resolved.actionId,
      values: resolved.values,
    })
  }

  async closeInterruptedCards(signal: AbortSignal): Promise<void> {
    await this.questions.closeInterrupted(signal)
  }

  /**
   * Real card & WAF health read by OpsService.doctor().
   */
  getCardHealth(): OctoCardHealth {
    return this.wafState.getHealth()
  }

  /**
   * Record a card/transport error against WafFallbackState and AccountTelemetry.
   * Official JSON business 403s fail closed and never trigger fallback.
   */
  recordCardError(error: unknown): ReturnType<WafFallbackState['recordError']> {
    const decision = this.wafState.recordError(toWafErrorLike(error), this.#now())
    if (decision.reason === 'waf_blocked' || decision.reason === 'already_typing') {
      this.#telemetry.recordWafBlock(this.#now())
      this.#onMetricsChanged?.()
    }
    return decision
  }

  /**
   * Bypass queue and immediately abort active turns + stop pending jobs on a route.
   */
  stopRoute(channelType: ChannelType, channelId: string): number {
    const key = `${channelType}:${channelId}`
    if (this.#nextCard?.route === key) this.#nextCard = undefined
    this.#active.get(key)?.controller.abort(new Error('octo_user_stop'))
    return this.#store.stopRouteJobs(channelType, channelId)
  }

  abortAll(): void {
    this.#nextCard = undefined
    for (const { controller: ctrl } of this.#active.values()) {
      ctrl.abort(new Error('account_stopping'))
    }
    this.#active.clear()
  }

  #resolveCommand(job: JobRow, meta: ParsedJobMetadata, account: AccountRecord): {
    command?: SlashCommand
    arg?: string
  } {
    if (meta.command) return { command: meta.command, arg: meta.commandArg }
    const ownerUid = this.#getBotConfig().ownerUid ?? this.#ownerUid
    const parsed = parseSafeCommand(
      job.input,
      {
        sendMode: account.sendMode,
        dmCommands: account.dmCommands,
        groupCommands: account.groupCommands,
        allowFiles: account.allowFiles,
      },
      {
        routeAllowed: true,
        actorApproved: true,
        hasAttachments: Boolean(meta.attachments?.length),
        channelType: job.channel_type,
        isBotOwner: ownerUid !== undefined ? job.sender === ownerUid : true,
        botUid: account.botUid,
      },
    )
    if (parsed.kind === 'command') {
      return { command: parsed.command, ...(parsed.arg !== undefined ? { arg: parsed.arg } : {}) }
    }
    return {}
  }

  async #deliverText(
    route: { channel_id: string; channel_type: ChannelType },
    text: string,
    signal: AbortSignal,
    mention?: unknown,
    notice?: string,
  ): Promise<string> {
    const bounded = boundedMarkdown(text)
    const segments = textSegments(bounded)
    const parts = segments.length > 0 ? segments : [bounded]
    let lastId = ''
    try {
      for (let i = 0; i < parts.length; i++) {
        signal.throwIfAborted()
        const part = parts[i]!
        // Attach to an existing message, without shifting mention offsets or
        // introducing an extra request at the Markdown segmentation boundary.
        lastId = await this.#api.send(
          route.channel_id,
          i === 0 ? withDeliveryNotice(part, notice) : part,
          signal,
          route.channel_type,
          undefined,
          i === 0 ? mention : undefined,
        )
      }
    } catch (error) {
      if (lastId) throw new PartialTextSendError(lastId, error)
      throw error
    }
    return lastId
  }

  async #runSlashCommand(
    command: SlashCommand,
    arg: string | undefined,
    job: JobRow,
    account: AccountRecord,
    convKey: string,
    channelId: string,
    signal: AbortSignal,
  ): Promise<string> {
    const route = { channel_id: channelId, channel_type: job.channel_type }
    const nowMs = this.#now()

    const send = (text: string): Promise<string> => {
      signal.throwIfAborted()
      if (!this.#store.markJobSending(job.seq)) throw new Error('job_not_sendable')
      return this.#deliverText(route, text, signal)
    }

    switch (command) {
      case 'help':
        return await send(SAFE_COMMAND_HELP)

      case 'status': {
        const current = this.#store.session(convKey, account.idleMinutes, nowMs, false)
        const m = this.#telemetry.metrics(nowMs)
        const health = this.getCardHealth()
        const healthLabel = health.profile === 'typing'
          ? '降级纯文本'
          : health.wafBlockedCount > 0
            ? `正常（已避让拦截 ${health.wafBlockedCount} 次）`
            : '正常'
        const lines = [
          `机器人：${account.label}（${account.botKind === 'app' ? '应用机器人' : '用户机器人'}）`,
          `当前会话：\`${current.session_id}\``,
          `模型：${account.provider && account.model ? `${account.provider}/${account.model}` : '宿主默认'}`,
          `状态卡片：${healthLabel}`,
          `24 小时统计：共 ${m.turnsTotal} 轮 · 成功 ${m.turnsSucceeded} · 失败 ${m.turnsFailed} · 进行中 ${m.activeTurns}`,
        ]
        return await send(lines.join('\n'))
      }

      case 'new': {
        // CLEAN new session with NO handoff summary!
        const fresh = this.#store.session(convKey, 0, nowMs, true, job.message_seq ?? 0)
        this.#onConversationChanged?.(fresh.session_id, {
          channelType: job.channel_type,
          channelId,
          state: 'sent',
        })
        return await send('已开启全新的干净会话。')
      }

      case 'stop': {
        const stopped = this.#store.stopRouteJobs(job.channel_type, channelId, job.seq)
        return await send(stopped > 0 ? `已停止 ${stopped} 个任务。` : '当前频道没有正在运行的任务。')
      }

      case 'compact': {
        const current = this.#store.session(convKey, account.idleMinutes, nowMs, false)
        const override = this.#store.getChannelOverride(channelId)
        const modelProfile = override?.provider && override?.model
          ? { provider: override.provider, model: override.model, reasoningEffort: override.reasoningEffort }
          : undefined
        const result = await this.#dsh.compactSession(current.session_id, signal, modelProfile)
        if (result.ok) {
          this.#telemetry.recordCompaction(nowMs)
          this.#onMetricsChanged?.()
          return await send('当前会话上下文已完成压缩。')
        }
        return await send(`上下文压缩未执行：${result.reason ?? 'unavailable'}。`)
      }

      case 'rules': {
        if (job.channel_type === 1) {
          return await send('私聊会话不适用群规则文档。')
        }
        const docs = await this.#api.rules(job.channel_type, channelId, account.threadRuleMode, signal)
        const summary = docs.map((d) =>
          `- [${d.kind}] v${d.version}：${d.status === 'present' ? `${d.markdown.length} 字符` : '空'}`,
        )
        return await send(`当前频道规则：\n${summary.join('\n')}`)
      }

      case 'tools': {
        const ops = this.#channelApi.operations()
        const lines = [
          `权限级别：${account.permission}`,
          `工具范围：${account.toolScope}`,
          `允许文件：${account.allowFiles ? '是' : '否'}`,
          `自动语音转写：${account.autoTranscribeVoice ? '是' : '否'}`,
          `频道可用操作数：${ops.length}`,
        ]
        return await send(lines.join('\n'))
      }

      case 'model': {
        const existing = this.#store.getChannelOverride(channelId) ?? {}
        if (!arg) {
          const eff = resolveChannelConfig(account, channelId, { [channelId]: existing })
          const label = eff.provider && eff.model ? `${eff.provider}/${eff.model}` : '宿主默认模型'
          return await send(`当前频道模型：${label}`)
        }
        if (arg === 'reset' || arg === 'default') {
          const { provider: _p, model: _m, reasoningEffort: _r, ...rest } = existing
          this.#store.saveChannelOverride(channelId, Object.keys(rest).length > 0 ? rest : null, nowMs)
          return await send('已恢复使用账号默认模型。')
        }
        const slash = arg.indexOf('/')
        if (slash <= 0 || slash === arg.length - 1) {
          return await send('用法：`/model provider/model` 或 `/model reset`。')
        }
        const provider = arg.slice(0, slash)
        const model = arg.slice(slash + 1)
        const nextOverride = validateChannelOverride({
          ...existing,
          provider,
          model,
        })
        this.#store.saveChannelOverride(channelId, nextOverride, nowMs)
        return await send(`已切换当前频道模型为 \`${provider}/${model}\`。`)
      }
    }
  }

  async #openProgressCard(
    route: { channel_id: string; channel_type: ChannelType },
    reasoningId: string,
    account: AccountRecord,
    detailLevel: ProgressDetail,
    signal: AbortSignal,
    lane: LaneProgress,
    resume?: CardHandoff,
  ): Promise<ProgressCard> {
    const empty = { seq: 0, lastEditMs: 0, lane }
    if (account.progress === 'off') return empty

    if (account.progress === 'typing' || !this.wafState.canSendCard()) {
      await this.#api.typing(route, signal).catch(() => {})
      return empty
    }

    const mode = this.wafState.profile === 'compact' ? 'compact' : 'display'
    const frame = renderProgressFrame({
      mode,
      reasoningId,
      phase: 'running',
      seconds: 0,
      previous: resume?.previous,
      pending: lane.count,
      timing: { waitMs: lane.waitMs, executionMs: 0 },
      detailLevel,
      expansion: account.progressExpansion,
    })
    // The first live edit is throttled for 1200 ms and carries a new elapsed time.
    try {
      const payload = frame as unknown as Record<string, unknown>
      const seq = (resume?.seq ?? 0) + 1
      const messageId = resume?.messageId ?? await this.#api.progressCard(route, payload, signal)
      if (resume) {
        await this.#api.editProgress(route, messageId, payload, seq, true, signal)
        lane.previous = resume.previous
      }
      this.#onCardOpened?.(messageId, 'progress')
      return { messageId, seq, lastEditMs: this.#now(), lane }
    } catch (error) {
      const decision = this.recordCardError(error)
      if (decision.reason === 'official_business_403' || (decision.reason === 'ignored' && (error as { status?: number })?.status === 403)) {
        this.#log('progress_card_official_403_fail_closed')
        throw error
      }
      signal.throwIfAborted()
      await this.#api.typing(route, signal).catch(() => {})
      return empty
    }
  }

  async #updateProgressCard(
    route: { channel_id: string; channel_type: ChannelType },
    progress: ProgressCard,
    reasoningId: string,
    account: AccountRecord,
    phase: ProgressPhase | 'completed' | 'stopped' | 'error',
    startMs: number,
    extras: {
      readonly detailLevel?: ProgressDetail
      readonly expansion?: AccountRecord['progressExpansion']
      readonly step?: number
      readonly thinkingSeconds?: number
      readonly thinkingChars?: number
      readonly outputChars?: number
      readonly ttftMs?: number
      readonly activeTools?: number
      readonly activeToolLabel?: string
      readonly activeToolTarget?: string
      readonly toolTimeline?: readonly ProgressTimelineEntry[]
      readonly deliverableNames?: readonly string[]
      readonly backgroundNote?: string
      readonly calls?: number
      readonly files?: number
      readonly waiting?: boolean
      readonly approval?: boolean
      readonly detail?: string
    },
    signal: AbortSignal,
  ): Promise<void> {
    const isTerminal = phase === 'completed' || phase === 'stopped' || phase === 'error'
    if (progress.terminal) return
    if (isTerminal) progress.terminal = true
    if (!progress.messageId) {
      if (account.progress !== 'off' && !isTerminal) {
        await this.#api.typing(route, signal).catch(() => {})
      }
      return
    }
    if (!this.wafState.canSendCard()) return

    const nowMs = this.#now()
    if (!isTerminal && (progress.editing || progressThrottled(progress.lastEditMs, nowMs))) {
      return
    }

    const mode = this.wafState.profile === 'compact' ? 'compact' : 'display'
    const timing = { waitMs: progress.lane.waitMs, executionMs: Math.max(0, nowMs - startMs) }
    const frame = renderProgressFrame({
      mode,
      reasoningId,
      phase,
      timing,
      pending: progress.lane.count,
      previous: progress.lane.previous,
      seconds: Math.max(0, Math.floor((nowMs - startMs) / 1000)),
      expansion: extras.expansion ?? account.progressExpansion,
      ...extras,
    })
    // A terminal edit must always be persisted, even after a transient update.
    // Before one hour the timer shows seconds or finer, so a 1200 ms
    // edit interval guarantees distinct frames. Hour-scale labels round to minutes.
    if (!isTerminal && timing.executionMs >= 3_600_000) {
      progress.deduper ??= new ProgressFrameDeduper()
      if (!progress.deduper.evaluate(frame).changed) return
    }

    progress.seq += 1
    progress.lastEditMs = nowMs
    if (!isTerminal) progress.editing = true
    try {
      await this.#api.editProgress(
        route,
        progress.messageId,
        frame as unknown as Record<string, unknown>,
        progress.seq,
        !isTerminal,
        signal,
      )
      if (phase === 'completed') progress.lane.completed = { ...timing, ttftMs: extras.ttftMs, step: extras.step }
    } catch (error) {
      this.recordCardError(error)
    } finally {
      if (!isTerminal) progress.editing = false
    }
  }

  async execute(job: JobRow, externalSignal: AbortSignal): Promise<void> {
    if (job.state !== 'queued' && job.state !== 'ready') return
    const startMs = this.#now()
    const account = this.#getAccount()
    const botConfig = this.#getBotConfig()
    const channelId = job.channel_id ?? job.sender
    const route = { channel_id: channelId, channel_type: job.channel_type }
    const routeId = `${job.channel_type}:${channelId}`
    if (this.#active.has(routeId)) return
    const convKey = conversationKey(job.channel_type, channelId)
    const meta = parseJobMetadata(job.metadata)

    const turnFsm = new DshTurnFSM('acquiring')
    const controller = new AbortController()
    const combinedSignal = AbortSignal.any([externalSignal, controller.signal])
    const next = this.#nextCard?.route === routeId ? this.#nextCard : undefined
    if (next) this.#nextCard = undefined
    const carry = next && next.pending[0] === job.seq && next.card.expires >= startMs
      && next.card.sender === job.sender ? next : undefined
    const lane: LaneProgress = {
      controller,
      pending: job.following?.slice(0, 2) ?? carry?.pending.slice(1) ?? [],
      count: job.following?.length ?? (carry ? carry.count - 1 : 0),
      waitMs: job.received_ms > 0 ? Math.max(0, startMs - job.received_ms) : 0,
    }
    this.#active.set(routeId, lane)
    const turnHandle = this.#telemetry.beginTurn(startMs)
    const reasoningId = randomUUID()
    let progress: ProgressCard = {
      lane,
      seq: 0,
      lastEditMs: 0,
    }
    let progressTicker: ReturnType<typeof setInterval> | undefined
    const stopProgressTicker = (): void => {
      if (progressTicker !== undefined) {
        clearInterval(progressTicker)
        progressTicker = undefined
      }
    }
    let progressDetail: ProgressDetail = account.progressDetail ?? 'detailed'
    let progressExpansion = account.progressExpansion
    const deliverables: string[] = []
    let deliverableNames: string[] = []
    let toolCalls = 0
    let activeTools = 0
    let activeToolLabel = ''
    let activeToolTarget: string | undefined
    let currentPhase: ProgressPhase = 'running'
    let currentStep = 0
    let thinkingStartMs: number | undefined
    let thinkingChars = 0
    let outputChars = 0
    let ttftMs: number | undefined
    let waitingQuestion = false
    let waitingApproval = false
    let backgroundNote: string | undefined
    const toolMap = new Map<string, ProgressTimelineEntry>()
    const liveExtras = () => ({
      detailLevel: progressDetail,
      expansion: progressExpansion,
      step: currentStep > 0 ? currentStep : undefined,
      thinkingSeconds: thinkingStartMs !== undefined ? Math.max(0, Math.floor((this.#now() - thinkingStartMs) / 1000)) : undefined,
      thinkingChars: thinkingChars > 0 ? thinkingChars : undefined,
      outputChars: outputChars > 0 ? outputChars : undefined,
      ttftMs,
      activeTools,
      activeToolLabel: activeTools > 0 ? activeToolLabel : undefined,
      activeToolTarget: activeTools > 0 ? activeToolTarget : undefined,
      toolTimeline: [...toolMap.values()],
      deliverableNames: deliverableNames.length > 0 ? deliverableNames : undefined,
      backgroundNote,
      calls: toolCalls,
      waiting: waitingQuestion,
      approval: waitingApproval,
    })

    // Retain the receipt until the local terminal transition commits. Failure
    // of that write is not evidence of a failed Octo send.
    let sentId = ''
    const markReview = (issue: string, confirmedId?: string): void => {
      this.#store.reviewJob(job.seq, lane.merged ? 'steer_unconfirmed:' + issue : issue, confirmedId)
      if (lane.merged) for (const id of lane.merged) this.#store.reviewJob(id, 'steer_unconfirmed', confirmedId)
      const count = this.#store.reviewCount()
      this.#telemetry.setReviewCount(count, this.#now())
      this.#onReviewChanged?.(count)
    }

    try {
      combinedSignal.throwIfAborted()
      // A ready row has already executed its tools. Older rows may have unrecorded
      // deliverables. Never reconstruct those by repeating a host invocation.
      if (job.state === 'ready') {
        if (job.attempts !== 0 || job.result_id !== null || meta.delivery !== 'text-v1' || !job.reply?.trim()) {
          markReview('interrupted_ready')
          turnHandle.finish('failed', this.#now())
        } else if (!await this.#api.verifyLiveAccess(botConfig, jobWithRoute(job), combinedSignal)) {
          this.#store.ignoreJob(job.seq, 'delivery_access_revoked')
          turnHandle.finish('stopped', this.#now())
        } else {
          combinedSignal.throwIfAborted()
          const members = job.channel_type === 1 ? [] : await this.#api
            .getGroupMembers(channelId.split('____')[0]!, combinedSignal).catch(() => [])
          const mentioned = finalMentions(unwrapOctoCardReply(job.reply).text, members)
          combinedSignal.throwIfAborted()
          if (!this.#store.markJobSending(job.seq)) throw new Error('job_not_sendable')
          sentId = await this.#deliverText(route, mentioned.text || job.reply, combinedSignal, mentioned.mention)
          this.#store.markJobSent(job.seq, sentId)
          turnHandle.finish('succeeded', this.#now())
        }
        this.#onMetricsChanged?.()
        return
      }

      // 1. Check admission before any host work.
      const allowed = await this.#api.allowsMessage(
        botConfig,
        {
          sender: job.sender,
          channel_type: job.channel_type,
          channel_id: channelId,
          ambient: job.ambient === 1,
          message_id: job.message_id,
          ...(meta.directoryRecovery !== undefined ? { directoryRecovery: meta.directoryRecovery } : {}),
          ...(job.metadata ? { metadata: job.metadata } : {}),
        },
        combinedSignal,
      )
      combinedSignal.throwIfAborted()
      if (!allowed) {
        this.#store.ignoreJob(job.seq, 'admission_denied')
        turnHandle.finish('stopped', this.#now())
        this.#onMetricsChanged?.()
        return
      }

      // 2. Check safe slash commands (including queue-bypassing /stop, clean /new, /compact).
      const cmd = this.#resolveCommand(job, meta, account)
      if (cmd.command) {
        if (!this.#store.markJobRunning(job.seq, job.session_id)) throw new Error('job_not_queued')
        sentId = await this.#runSlashCommand(cmd.command, cmd.arg, job, account, convKey, channelId, combinedSignal)
        this.#store.markJobSent(job.seq, sentId)
        turnHandle.finish('succeeded', this.#now())
        this.#onMetricsChanged?.()
        return
      }

      // 3. Resolve permission-clamped channel override.
      const storedOverride = this.#store.getChannelOverride(channelId)
      const effectiveConfig = resolveChannelConfig(
        account,
        channelId,
        storedOverride ? { [channelId]: storedOverride } : undefined,
      )
      progressDetail = effectiveConfig.progressDetail ?? account.progressDetail ?? 'detailed'
      progressExpansion = effectiveConfig.progressExpansion ?? account.progressExpansion

      // 4. Parallel Promise.all fetch of rules + channelContext + attachments + readReceipt.
      const mediaCfg = {
        apiBase: this.#getApiBase(),
        token: this.#getToken(),
        ...(this.#fetchImpl ? { fetchImpl: this.#fetchImpl } : {}),
      }
      const rawAttachments = account.allowFiles && Array.isArray(meta.attachments) ? meta.attachments : []

      const [rulesDocs, recentResult, downloadedAttachments] = await Promise.all([
        job.channel_type === 1
          ? Promise.resolve<RuleDocument[]>([])
          : this.#api.rules(job.channel_type, channelId, effectiveConfig.threadRuleMode, combinedSignal).catch(() => []),
        this.#api.recentMessages(botConfig, route, job.message_seq ?? undefined, combinedSignal, meta.quoteId).catch(() => ({
          rows: [],
          more: false,
        })),
        rawAttachments.length > 0
          ? Promise.all(
              rawAttachments.map((att, sourceIndex) =>
                downloadAttachment(mediaCfg, att, combinedSignal)
                  .then((dl) => ({ ...dl, kind: att.kind, sourceIndex }))
                  .catch(() => null),
              ),
            ).then((items) => items.filter((x): x is NonNullable<typeof x> => x !== null))
          : Promise.resolve([]),
        this.#api.readReceipt(route, job.message_id, combinedSignal).catch(() => undefined),
      ])

      // Filtered downloads have dense indices. Never let a later attachment take a failed
      // one's position, especially across the quoted/current-message boundary.
      let order = Array.isArray(meta.parts) && meta.parts.length
        ? meta.parts as readonly OrderPart[]
        : undefined
      if (order && downloadedAttachments.length !== (meta.attachments?.length ?? 0)) {
        order = order.map((part) => {
          if (part.media === undefined) return part
          const media = downloadedAttachments.findIndex((item) => item.sourceIndex === part.media)
          return media < 0
            ? { text: account.allowFiles ? '【附件下载失败】' : '【账号未启用附件】' }
            : { ...part, media }
        })
      }

      // 5. Opt-in autoTranscribeVoice (User Bot + allowFiles, fallback to DshHost.transcribeAudio).
      let promptText = job.input
      let transcripts: string[] | undefined
      if (
        effectiveConfig.autoTranscribeVoice
        && account.botKind === 'user'
        && account.allowFiles
        && downloadedAttachments.length > 0
      ) {
        for (const [index, audio] of downloadedAttachments.entries()) {
          if (audio.kind !== 'audio' && !audio.mime.startsWith('audio/')) continue
          combinedSignal.throwIfAborted()
          let text = ''
          try {
            const res = await this.#api.transcribe(
              { bytes: audio.bytes, mime: audio.mime, name: audio.name },
              'append',
              combinedSignal,
            )
            text = res.text.trim()
          } catch {
            // Fallback to DshHost STT service when Octo transcribe is unavailable.
            combinedSignal.throwIfAborted()
            text = (await this.#dsh.transcribeAudio(
              { bytes: audio.bytes, mime: audio.mime, name: audio.name },
              combinedSignal,
            )).trim()
          }
          if (text) (transcripts ??= [])[index] = text
        }
        if (transcripts && !order) {
          promptText = `${promptText ? `${promptText}\n\n` : ''}[语音转写]\n${transcripts.filter(Boolean).join('\n')}`
        }
      }

      combinedSignal.throwIfAborted()
      // 6. Acquire session & mark job running.
      let sessionRef = this.#store.session(convKey, account.idleMinutes, startMs, false)
      // A new DSH session alone cannot isolate messages returned by Octo sync.
      // Keep the explicit current input intact and limit only ambient history.
      const floor = sessionRef.historyAfterSeq
      const history = floor === undefined ? recentResult.rows
        : floor > 0 ? recentResult.rows.filter(row => row.seq > floor) : []
      if (!this.#store.markJobRunning(job.seq, sessionRef.session_id)) throw new Error('job_not_queued')
      this.#onConversationChanged?.(sessionRef.session_id, {
        channelType: job.channel_type,
        channelId,
        state: 'running',
      })
      turnFsm.send('claim')

      // 7. Open progress card (label: '正在处理').
      const resume = carry?.card.session === sessionRef.session_id ? carry.card : undefined
      progress = await this.#openProgressCard(route, reasoningId, account, progressDetail, combinedSignal, lane, resume)
      combinedSignal.throwIfAborted()

      // 8. Run DSH turn with streaming stage updates & live progress heartbeat.
      // Inbox ownership and reasoning may precede the first answer by seconds.
      // Use the same timestamp for the progress card and the telemetry sample.
      const markFirstText = (): void => {
        if (ttftMs !== undefined || combinedSignal.aborted) return
        const now = this.#now()
        ttftMs = Math.max(0, now - startMs)
        turnHandle.markTtft(now)
      }
      const pushLiveProgress = (): void => {
        if (!progress.messageId || combinedSignal.aborted || !this.wafState.canSendCard()
          || progressThrottled(progress.lastEditMs, this.#now())) return
        void this.#updateProgressCard(route, progress, reasoningId, account, currentPhase, startMs, liveExtras(), combinedSignal)
      }
      if (progress.messageId && progressDetail !== 'minimal') {
        progressTicker = setInterval(pushLiveProgress, 2500)
        progressTicker.unref?.()
      }

      const inScope = (current: AccountRecord, config: OctoBotConfig): boolean =>
          current.toolScope === 'admitted' ||
          (current.toolScope === 'owner' && job.sender === (config.ownerUid ?? this.#ownerUid)) ||
          (current.toolScope === 'private' && job.channel_type === 1)
      const admittedScope = inScope(account, botConfig)
      // Only unambiguous standalone text requests. Steer may change the task mid-turn.
      const plainReply = account.sendMode === 'queue' && job.channel_type === 1 && !job.ambient
        && !rawAttachments.length && !order && promptText === job.input
        && /^(?:请?只回复[ \t]+[A-Za-z0-9_-]{1,80}[。!！]?\s*$|不调用工具[，,。])/u.test(promptText.trim())
      const toolsAllowed = !plainReply && account.permission !== 'text-only' && admittedScope
      // Native channel operations have their own permission checks. DSH may
      // expose them on a turn where workspace tools are unavailable.
      const authorizeChannel = (requireScope = false): boolean => {
        if (combinedSignal.aborted) return false
        const config = this.#getBotConfig()
        const current = this.#getAccount()
        return current.cwd === account.cwd && (!requireScope || (admittedScope && inScope(current, config)))
          && permitsRoute({ ...config, botKind: config.botKind ?? current.botKind }, job.sender, job.channel_type, channelId)
      }
      const authorizeTools = () => toolsAllowed && this.#getAccount().permission !== 'text-only' && authorizeChannel(true)
      const mountedTools = plainReply ? undefined : this.#channelApi.buildToolSpecs(route, job.sender)
      const routeName = this.#store.navigationName(job.channel_type, channelId)

      const runTurn = async (ref: typeof sessionRef): Promise<string> =>
        this.#dsh.run(
          { session_id: ref.session_id, created: ref.created === 1 },
          promptText,
          async () => {
            combinedSignal.throwIfAborted()
            this.#store.sessionCreated(convKey, ref.session_id)
          },
          combinedSignal,
          rulesDocs.length > 0 ? rulesDocs : undefined,
          (stage) => {
            if (stage === 'question') {
              waitingQuestion = true
              waitingApproval = false
              this.#telemetry.recordQuestionWait(this.#now())
              pushLiveProgress()
            } else if (stage === 'approval') {
              waitingApproval = true
              waitingQuestion = false
              this.#telemetry.recordApprovalWait(this.#now())
              pushLiveProgress()
            } else if (stage === 'background') {
              currentPhase = 'background'
              backgroundNote = '等待后台协同任务完成'
              pushLiveProgress()
            } else if (stage === 'responding') {
              waitingQuestion = false
              waitingApproval = false
              backgroundNote = undefined
              currentPhase = 'responding'
              pushLiveProgress()
            } else if (stage === 'steered') {
              // The card and elapsed clock belong to the entire Octo task.
              // Text and reasoning counters belong to the new model attempt.
              thinkingStartMs = undefined
              thinkingChars = 0
              outputChars = 0
              currentStep = 0
              currentPhase = 'running'
            } else if (stage === 'running') {
              waitingQuestion = false
              waitingApproval = false
              if (currentPhase !== 'responding') currentPhase = 'running'
              pushLiveProgress()
            }
          },
          effectiveConfig.timeoutMs ?? account.timeoutMs,
          toolsAllowed,
          {
            channelId,
            channelType: job.channel_type,
            senderId: job.sender,
            taskContext: true,
            onSteer: account.sendMode === 'steer' && !job.ambient && !lane.count
              ? this.#steering(lane, job, ref.session_id, combinedSignal, () => {
                const current = this.#getAccount()
                return current.sendMode === 'steer' && current.permission === account.permission
                  && current.toolScope === account.toolScope && !waitingQuestion && !waitingApproval
                  && currentPhase !== 'background' && authorizeChannel()
              })
              : undefined,
            authorizeTools,
            ...(toolsAllowed
              ? { approval: { runId: job.message_id, requester: job.sender } }
              : {}),
            ...(mountedTools && mountedTools.specs.length > 0
              ? {
                  channelTools: {
                    specs: mountedTools.specs,
                    guidance: mountedTools.guidance,
                    execute: async (toolName, args, toolSignal) => {
                      if (!authorizeChannel()) throw new Error('octo_access_denied')
                      const opName = mountedTools.opByToolName.get(toolName)
                      if (!opName) throw new Error('unknown_channel_tool')
                      const verifyLive = (s: AbortSignal) => this.#api.verifyLiveAccess(
                        this.#getBotConfig(),
                        {
                          sender: job.sender,
                          channel_type: job.channel_type,
                          channel_id: channelId,
                          ambient: job.ambient === 1,
                          message_id: job.message_id,
                        },
                        s,
                      )
                      return this.#channelApi.dispatch(route, job.sender, opName, args, toolSignal, {
                        prepareFile: async (relPath, authorize, s) => {
                          if (!account.allowFiles || !this.#getAccount().allowFiles) throw new Error('files_disabled')
                          await authorize()
                          const file = await readDeliverable(account.cwd, relPath, s)
                          if (!authorizeChannel() || !this.#getAccount().allowFiles) throw new Error('files_disabled')
                          const uploaded = await prepareAttachment(mediaCfg, file, s)
                          return {
                            type: (uploaded.type === 2 ? 2 : 8) as 2 | 8,
                            url: uploaded.url,
                            name: file.name,
                            size: uploaded.size,
                            ...(uploaded.width ? { width: uploaded.width } : {}),
                            ...(uploaded.height ? { height: uploaded.height } : {}),
                          }
                        },
                        richtextActive: authorizeChannel,
                        authorizeRichtext: verifyLive,
                        registryActive: authorizeChannel,
                        authorizeRegistry: verifyLive,
                        authorizeSharedSend: () => authorizeChannel(true),
                      })
                    },
                  },
                }
              : {}),
            ...(order ? { order } : {}),
            channelConfig: {
              ...(effectiveConfig.provider && effectiveConfig.model
                ? { provider: effectiveConfig.provider, model: effectiveConfig.model, reasoningEffort: effectiveConfig.reasoningEffort }
                : {}),
              ...(effectiveConfig.agentPreset ? { agentPreset: effectiveConfig.agentPreset } : {}),
              ...(effectiveConfig.soul ? { soul: effectiveConfig.soul } : {}),
            },
            channelContext: history.length > 0 ? { messages: history } : undefined,
            attachments: downloadedAttachments.map((item, index) => ({
              bytes: item.bytes, name: item.name, mime: item.mime,
              ...(order && transcripts?.[index] ? { transcript: transcripts[index] } : {}),
            })),
            onTurnSnapshot: (snapshot) => {
              if (snapshot.budget.truncated.length > 0 || snapshot.budget.dropped.length > 0) {
                this.#telemetry.recordContextTruncation(
                  snapshot.budget.truncated.length + snapshot.budget.dropped.length,
                  this.#now(),
                )
              }
            },
            onDeliverables: (paths) => {
              deliverables.push(...paths)
            },
            onStream: (info) => {
              if (info.kind === 'thinking') {
                if (thinkingStartMs === undefined) thinkingStartMs = this.#now()
                thinkingChars = info.chars
              } else {
                if (ttftMs === undefined && info.chars > 0) markFirstText()
                outputChars = info.chars
                currentPhase = 'responding'
              }
              pushLiveProgress()
            },
            onTrace: (item) => {
              if (item.kind === 'step_start' && item.step) {
                currentStep = item.step
                pushLiveProgress()
                return
              }
              if (item.kind === 'tool_start') {
                toolCalls += 1
                activeTools += 1
                activeToolLabel = progressToolLabel(item.toolName)
                activeToolTarget = item.target
                toolMap.set(item.callId, {
                  toolName: item.toolName,
                  label: activeToolLabel,
                  ...(item.target ? { target: item.target } : {}),
                  status: 'active',
                })
              } else if (item.kind === 'tool_end') {
                activeTools = Math.max(0, activeTools - 1)
                const existing = toolMap.get(item.callId)
                toolMap.set(item.callId, {
                  toolName: item.toolName,
                  label: existing?.label ?? progressToolLabel(item.toolName),
                  ...(item.target ?? existing?.target ? { target: item.target ?? existing?.target } : {}),
                  status: item.status === 'failed' ? 'failed' : 'done',
                  ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
                })
              }
              pushLiveProgress()
            },
            onQuestion: async (questions, qSignal) => {
              const answer = await this.questions.ask(
                questions.map((q) => ({
                  id: q.id,
                  question: q.question,
                  ...(q.intent !== undefined ? { intent: q.intent } : {}),
                  ...(q.header ? { header: q.header } : {}),
                  ...(q.detail ? { detail: q.detail } : {}),
                  ...(q.multiSelect !== undefined ? { multiSelect: q.multiSelect } : {}),
                  ...(q.options ? { options: q.options } : {}),
                })),
                {
                  sender: job.sender,
                  session_id: ref.session_id,
                  channel_id: channelId,
                  channel_type: job.channel_type,
                },
                qSignal,
                () => {},
                authorizeTools,
              )
              return {
                answers: answer.answers.map((a) => ({
                  id: a.id,
                  selected: a.selected,
                  ...(a.custom !== undefined ? { custom: a.custom } : {}),
                })),
              }
            },
          },
        )

      let replyText: string
      try {
        replyText = await runTurn(sessionRef)
      } catch (err) {
        combinedSignal.throwIfAborted()
        if (!lane.merged && err instanceof Error && err.message === 'session_missing') {
          sessionRef = this.#store.session(convKey, 0, this.#now(), true)
          if (!this.#store.replaceRunningSession(job.seq, sessionRef.session_id)) throw new Error('job_not_running')
          this.#onConversationChanged?.(sessionRef.session_id, {
            channelType: job.channel_type,
            channelId,
            state: 'running',
          })
          replyText = await runTurn(sessionRef)
        } else {
          throw err
        }
      } finally {
        lane.offer = undefined
      }

      combinedSignal.throwIfAborted()
      if (lane.steerUnconfirmed) throw new Error('prompt_discarded')
      if (replyText.length > 0) markFirstText()
      turnFsm.send('commit')
      stopProgressTicker()
      // A partially committed merged turn cannot be resumed as a single text job.
      if (!this.#store.markJobReady(job.seq, replyText, !lane.merged && deliverables.length === 0 ? { delivery: 'text-v1' } : null)) {
        throw new Error('job_not_running')
      }

      // 9. Live delivery re-authorization before sending outbound reply.
      const stillAllowed = await this.#api.verifyLiveAccess(
        this.#getBotConfig(),
        jobWithRoute(job),
        combinedSignal,
      )
      combinedSignal.throwIfAborted()
      if (!stillAllowed) {
        this.#store.ignoreJob(job.seq, 'delivery_access_revoked')
        if (lane.merged) for (const id of lane.merged) this.#store.ignoreJob(id, 'delivery_access_revoked')
        await this.#updateProgressCard(route, progress, reasoningId, account, 'stopped', startMs, {
          calls: toolCalls,
          detail: '发送前权限校验未通过',
        }, combinedSignal)
        turnHandle.finish('stopped', this.#now())
        this.#onMetricsChanged?.()
        return
      }

      // 10. Prepare deliverables & compose rich media plan (type 14 multi-image + text).
      currentPhase = 'delivering'
      await this.#updateProgressCard(route, progress, reasoningId, account, 'delivering', startMs, liveExtras(), combinedSignal)
      combinedSignal.throwIfAborted()

      let preparedFiles: Array<{
        name: string
        mime: string
        url: string
        size: number
        width?: number
        height?: number
        type: number
      }> = []
      if (deliverables.length > 0 && account.allowFiles && !this.#getAccount().allowFiles) {
        throw new Error('files_disabled')
      }
      if (deliverables.length > 0 && !account.allowFiles) {
        this.#log('deliverables_blocked_files_disabled')
      } else if (account.allowFiles && deliverables.length > 0) {
        const results = await Promise.all(
          deliverables.map(async (relPath) => {
            try {
              const file = await readDeliverable(account.cwd, relPath, combinedSignal)
              combinedSignal.throwIfAborted()
              if (!this.#getAccount().allowFiles) throw new Error('files_disabled')
              const uploaded = await prepareAttachment(mediaCfg, file, combinedSignal)
              return {
                name: file.name,
                mime: file.mime,
                url: uploaded.url,
                size: uploaded.size,
                ...(uploaded.width ? { width: uploaded.width } : {}),
                ...(uploaded.height ? { height: uploaded.height } : {}),
                type: uploaded.type,
              }
            } catch {
              this.#log('deliverable_failed')
              return null
            }
          }),
        )
        preparedFiles = results.filter((f): f is NonNullable<typeof f> => f !== null)
      }

      const members = job.channel_type === 1
        ? []
        : await this.#api.getGroupMembers(channelId.split('____')[0]!, combinedSignal).catch(() => [])
      const unwrapped = unwrapOctoCardReply(replyText)
      if (unwrapped.unwrapped) {
        this.#log('reply_card_json_unwrapped')
      }
      let finalReplyText = unwrapped.text
      if (preparedFiles.length > 0 && (!finalReplyText.trim() || finalReplyText.trim() === '已生成文件。')) {
        finalReplyText = `本次附件：${preparedFiles.map((f) => f.name).join('、')}`
      }
      const notice = preparedFiles.length < deliverables.length
        ? `附件未全部就绪（${preparedFiles.length}/${deliverables.length}）。${account.allowFiles
          ? '请检查工作区路径、文件权限及上传状态。'
          : '当前账号未启用附件收发，请在工作台开启「允许收发文件附件」。'}`
        : undefined
      const mentioned = finalMentions(finalReplyText, members)
      const plan = composeRichMediaPlan(mentioned.text, preparedFiles)

      combinedSignal.throwIfAborted()
      if (!this.#store.markJobSending(job.seq, lane.merged)) throw new Error('job_not_sendable')
      let confirmedFiles = 0
      let partialTextId: string | undefined
      try {
        if (plan.mode === 'richtext' && plan.images.length > 0) {
          const richPayload = buildRichTextPayload(
            withDeliveryNotice(plan.text, notice),
            plan.images.map((img) => ({
              url: String(img.url ?? ''),
              width: Number(img.width ?? 1),
              height: Number(img.height ?? 1),
              ...(img.name ? { name: String(img.name) } : {}),
              ...(typeof img.size === 'number' ? { size: img.size } : {}),
            })),
          )
          sentId = await this.#api.sendPayload(route, richPayload as unknown as Record<string, unknown>, combinedSignal)
          confirmedFiles = plan.images.length
        } else {
          sentId = await this.#deliverText(route, plan.text || replyText, combinedSignal, mentioned.mention, notice)
        }
        const remaining = plan.mode === 'files' ? [...plan.images, ...plan.files] : plan.files
        for (const item of remaining) {
          combinedSignal.throwIfAborted()
          await this.#api.sendPayload(route, {
            type: item['type'] === 2 ? 2 : 8,
            url: item.url,
            name: item.name,
            size: item.size,
          }, combinedSignal)
          confirmedFiles++
        }
      } catch (sendError) {
        if (sendError instanceof PartialTextSendError) partialTextId = sendError.confirmedId
        const cause = sendError instanceof PartialTextSendError ? sendError.cause : sendError
        if (cause instanceof OctoError && cause.status === 429) {
          this.#telemetry.recordRateLimited429(this.#now())
        }
      }
      if (!sentId || confirmedFiles !== deliverables.length) {
        const count = `${confirmedFiles}/${deliverables.length}`
        const issue = sentId ? `delivery_incomplete:${count}` : partialTextId ? 'send_partial' : 'send_unconfirmed'
        markReview(issue, sentId || partialTextId)
        await this.#updateProgressCard(route, progress, reasoningId, account, 'error', startMs, {
          calls: toolCalls,
          detail: sentId
            ? `正文已确认，附件已确认 ${count} 件。交付未完成，请先核对原会话。`
            : partialTextId ? '正文仅部分确认，已进入复核队列，请先核对原会话。' : '回复发送未确认，已进入复核队列',
        }, combinedSignal)
        turnHandle.finish('failed', this.#now())
        this.#onConversationChanged?.(sessionRef.session_id, {
          channelType: job.channel_type,
          channelId,
          ...(routeName ? { name: routeName } : {}),
          state: 'review',
        })
        this.#onMetricsChanged?.()
        return
      }

      this.#store.markJobSent(job.seq, sentId, lane.merged)
      deliverableNames = preparedFiles.map((f) => f.name)
      await this.#updateProgressCard(route, progress, reasoningId, account, 'completed', startMs, {
        ...liveExtras(),
        files: preparedFiles.length,
      }, combinedSignal)
      // Only completed, plain DM turns can lend their card to a known queued successor.
      if (lane.pending.length && lane.completed && progress.messageId && !combinedSignal.aborted
        && !toolCalls && !toolMap.size && !deliverables.length && !backgroundNote && (lane.previous?.length ?? 0) < 2) {
        this.#nextCard = {
          route: routeId, pending: lane.pending, count: lane.count,
          card: {
            session: sessionRef.session_id, sender: job.sender, messageId: progress.messageId,
            seq: progress.seq, previous: [...(lane.previous ?? []), lane.completed], expires: this.#now() + 5000,
          },
        }
      }
      turnHandle.finish('succeeded', this.#now())
      this.#onConversationChanged?.(sessionRef.session_id, {
        channelType: job.channel_type,
        channelId,
        ...(routeName ? { name: routeName } : {}),
        state: 'sent',
      })
      this.#onMetricsChanged?.()
    } catch (error) {
      stopProgressTicker()
      const cause = error instanceof PartialTextSendError ? error.cause : error
      if (cause instanceof OctoError && cause.status === 429) {
        this.#telemetry.recordRateLimited429(this.#now())
      }
      if (!this.#store.db.isOpen) {
        turnHandle.finish('stopped', this.#now())
        return
      }
      if (this.#store.getJob(job.seq)?.state === 'sending') {
        if (sentId) markReview('delivery_state_unconfirmed', sentId)
        else if (error instanceof PartialTextSendError) markReview('send_partial', error.confirmedId)
        else markReview('send_unconfirmed')
        turnHandle.finish('failed', this.#now())
      } else if (controller.signal.aborted || externalSignal.aborted) {
        this.#store.stopJob(job.seq, lane.merged)
        await this.#updateProgressCard(route, progress, reasoningId, account, 'stopped', startMs, {
          detail: '任务已停止',
        }, new AbortController().signal).catch(() => {})
        turnHandle.finish('stopped', this.#now())
      } else {
        const msg = error instanceof Error ? error.message : 'turn_failed'
        const causeMsg = error instanceof Error && error.cause instanceof Error
          ? error.cause.message
          : error instanceof Error && typeof error.cause === 'string'
            ? error.cause
            : ''
        const combined = causeMsg ? `${msg}: ${causeMsg}` : msg
        const issue = combined.slice(0, 128)
        this.#log('turn_failed')
        markReview(issue)
        await this.#updateProgressCard(route, progress, reasoningId, account, 'error', startMs, {
          detail: friendlyTurnError(issue),
        }, new AbortController().signal).catch(() => {})
        turnHandle.finish('failed', this.#now())
      }
      this.#onMetricsChanged?.()
    } finally {
      stopProgressTicker()
      if (this.#active.get(routeId) === lane) this.#active.delete(routeId)
      if (progress.messageId) this.#onCardClosed?.(progress.messageId)
    }
  }
}
