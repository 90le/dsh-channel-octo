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
  type WafErrorLike,
} from '../core/index.ts'
import type { ChannelApi } from '../infra/channel-api/index.ts'
import {
  QuestionBridge,
  readDeliverable,
  type DshHost,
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
  readonly onCardOpened?: (messageId: string) => void
  readonly onCardClosed?: (messageId: string) => void
  readonly onMetricsChanged?: () => void
  readonly onConversationChanged?: (sessionId: string, route: { channelType: ChannelType; channelId: string; name?: string; state: string }) => void
  readonly onReviewChanged?: (reviewCount: number) => void
  readonly now?: () => number
  readonly log?: (event: string) => void
}

interface ParsedJobMetadata {
  readonly command?: SlashCommand
  readonly commandArg?: string
  readonly quoteId?: string
  readonly attachments?: readonly NormalizedAttachment[]
  readonly parts?: readonly Record<string, unknown>[]
  readonly directoryRecovery?: unknown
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
    ?? ('officialCode' in error && typeof (error as { officialCode?: unknown }).officialCode === 'string'
      ? (error as { officialCode: string }).officialCode
      : undefined)
  const contentType = 'contentType' in error && typeof (error as { contentType?: unknown }).contentType === 'string'
    ? (error as { contentType: string }).contentType
    : undefined
  const explicitWaf = isWafBlocked(error)
    || ('wafBlocked' in error && (error as { wafBlocked?: unknown }).wafBlocked === true)
  return {
    ...(status !== undefined ? { status } : {}),
    ...(officialCode !== undefined ? { officialCode } : {}),
    ...(officialCode !== undefined ? { isOfficial: true } : {}),
    ...(contentType !== undefined ? { contentType } : {}),
    ...(explicitWaf ? { wafBlocked: true } : {}),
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
  readonly #onCardOpened: ((messageId: string) => void) | undefined
  readonly #onCardClosed: ((messageId: string) => void) | undefined
  readonly #onMetricsChanged: (() => void) | undefined
  readonly #onConversationChanged: TurnRunnerOptions['onConversationChanged']
  readonly #onReviewChanged: ((reviewCount: number) => void) | undefined
  readonly #now: () => number
  readonly #log: (event: string) => void

  readonly wafState = new WafFallbackState('compact')
  readonly questions: QuestionBridge
  readonly #questionBindings = new Map<string, QuestionCardBinding>()
  readonly #activeControllers = new Map<string, Set<AbortController>>()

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
        editProgress: (route, messageId, frame, _key, final, signal) => {
          const receipt = buildReceiptCardFrame(frame.title, frame.text, final ? 'Good' : 'Default')
          return this.#api.editProgress(
            { channel_id: route.channel_id, channel_type: route.channel_type as ChannelType },
            messageId,
            receipt as unknown as Record<string, unknown>,
            1,
            false,
            signal,
          )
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
          if (err && typeof err === 'object') {
            (err as { cardNotSent?: boolean }).cardNotSent = true
          }
          throw err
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
        let built = createInteractiveCard(activeForm, { maxInputTextBytes })
        if (!supportsInteractiveProfile(profile, built.payload) && Array.isArray(form.inputs) && form.inputs.length > 1) {
          // Graceful downgrade: if Input.Text is not advertised, keep the interactive choice buttons.
          const choiceOnly = form.inputs.filter((spec) => spec.kind === 'choice')
          if (choiceOnly.length > 0) {
            activeForm = { ...form, inputs: choiceOnly }
            built = createInteractiveCard(activeForm, { maxInputTextBytes })
          }
        }
        if (!supportsInteractiveProfile(profile, built.payload)) {
          throw new InteractiveCardError('card_profile_unavailable', true)
        }
        if (authorize() !== true) throw new InteractiveCardError('octo_access_denied', true)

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
        bindCard: (binding) => {
          this.#questionBindings.set(binding.messageId, binding)
          this.#store.saveCardBinding(binding.messageId, JSON.stringify(binding), this.#now() + 30 * 60_000)
          this.#onCardOpened?.(binding.messageId)
        },
        finishQuestionCard: (messageId) => {
          this.#questionBindings.delete(messageId)
          this.#onCardClosed?.(messageId)
        },
        questionFeedbackSent: (messageId) => {
          this.#questionBindings.delete(messageId)
          this.#onCardClosed?.(messageId)
        },
        unfinishedQuestionCards: () => [...this.#questionBindings.values()],
      },
      log: this.#log,
    })
  }

  /**
   * Intercept a plain-text chat reply when the same sender has an active question in this channel.
   * Never intercepts `/stop`. Returns true if the message answered the pending question.
   */
  tryAnswerQuestionText(admitted: {
    readonly sender: string
    readonly channelId: string
    readonly channelType: number
    readonly text: string
    readonly command?: string
  }): boolean {
    if (admitted.command === 'stop') return false
    const pending = this.questions.match({
      sender: admitted.sender,
      channelId: admitted.channelId,
      channelType: admitted.channelType,
    })
    if (!pending) return false
    return this.questions.text(pending, admitted.text)
  }

  /**
   * Route an Octo `card_action` event into the active interactive question/approval card.
   */
  async handleCardEvent(rawEvent: unknown, signal?: AbortSignal): Promise<boolean> {
    const action = parseCardAction(rawEvent)
    if (!action) return false
    const binding = (this.questions.current?.binding?.messageId === action.messageId
      ? this.questions.current.binding
      : undefined) ?? this.#questionBindings.get(action.messageId)
    if (!binding || !binding.cardNonce || !binding.accountScope || !binding.operatorUid || !binding.actionIds || !binding.expiresAt) {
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

    const pending = this.questions.match({
      sender: resolved.operatorUid,
      channelId: resolved.route.channel_id,
      channelType: resolved.route.channel_type,
    })
    if (binding.questionKey && pending?.key === binding.questionKey) {
      if (resolved.invalidInputs) {
        await this.questions.rejectCard(pending)
        return true
      }
      return this.questions.card(pending, binding.questionKey, resolved.selection, {
        actionId: resolved.actionId,
        values: resolved.values,
      })
    }

    if (binding.questionKey) {
      await this.questions.closeCard(binding, '这次提问的等待已结束，答案未提交。请重新发起提问。', signal)
    }
    return false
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
    let stopped = 0
    const controllers = this.#activeControllers.get(key)
    if (controllers) {
      for (const ctrl of controllers) {
        ctrl.abort(new Error('octo_user_stop'))
        stopped += 1
      }
    }
    const rows = this.#store.stmts.allRows<{ seq: number }>(
      `SELECT seq FROM jobs
       WHERE channel_type = ? AND COALESCE(channel_id, sender) = ?
         AND state IN ('queued', 'running', 'ready', 'sending')`,
      channelType,
      channelId,
    )
    for (const row of rows) {
      if (this.#store.stopJob(row.seq)) stopped += 1
    }
    return stopped
  }

  abortAll(): void {
    for (const controllers of this.#activeControllers.values()) {
      for (const ctrl of controllers) {
        ctrl.abort(new Error('account_stopping'))
      }
    }
    this.#activeControllers.clear()
  }

  #registerController(key: string, ctrl: AbortController): () => void {
    let set = this.#activeControllers.get(key)
    if (!set) {
      set = new Set()
      this.#activeControllers.set(key, set)
    }
    set.add(ctrl)
    return () => {
      set?.delete(ctrl)
      if (set && set.size === 0) this.#activeControllers.delete(key)
    }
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
  ): Promise<string> {
    const bounded = boundedMarkdown(text)
    const segments = textSegments(bounded)
    const parts = segments.length > 0 ? segments : [bounded]
    let lastId = ''
    for (let i = 0; i < parts.length; i++) {
      signal.throwIfAborted()
      const part = parts[i]!
      lastId = await this.#api.send(
        route.channel_id,
        part,
        signal,
        route.channel_type,
        undefined,
        i === 0 ? mention : undefined,
      )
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

    switch (command) {
      case 'help':
        return await this.#deliverText(route, SAFE_COMMAND_HELP, signal)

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
        return await this.#deliverText(route, lines.join('\n'), signal)
      }

      case 'new': {
        // CLEAN new session with NO handoff summary!
        const fresh = this.#store.session(convKey, 0, nowMs, true)
        this.#onConversationChanged?.(fresh.session_id, {
          channelType: job.channel_type,
          channelId,
          state: 'sent',
        })
        return await this.#deliverText(route, '已开启全新的干净会话。', signal)
      }

      case 'stop': {
        const stopped = this.stopRoute(job.channel_type, channelId)
        return await this.#deliverText(route, stopped > 0 ? `已停止 ${stopped} 个任务。` : '当前频道没有正在运行的任务。', signal)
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
          return await this.#deliverText(route, '当前会话上下文已完成压缩。', signal)
        }
        return await this.#deliverText(route, `上下文压缩未执行：${result.reason ?? 'unavailable'}。`, signal)
      }

      case 'rules': {
        if (job.channel_type === 1) {
          return await this.#deliverText(route, '私聊会话不适用群规则文档。', signal)
        }
        const docs = await this.#api.rules(job.channel_type, channelId, account.threadRuleMode, signal)
        const summary = docs.map((d) =>
          `- [${d.kind}] v${d.version}：${d.status === 'present' ? `${d.markdown.length} 字符` : '空'}`,
        )
        return await this.#deliverText(route, `当前频道规则：\n${summary.join('\n')}`, signal)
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
        return await this.#deliverText(route, lines.join('\n'), signal)
      }

      case 'model': {
        const existing = this.#store.getChannelOverride(channelId) ?? {}
        if (!arg) {
          const eff = resolveChannelConfig(account, channelId, { [channelId]: existing })
          const label = eff.provider && eff.model ? `${eff.provider}/${eff.model}` : '宿主默认模型'
          return await this.#deliverText(route, `当前频道模型：${label}`, signal)
        }
        if (arg === 'reset' || arg === 'default') {
          const { provider: _p, model: _m, reasoningEffort: _r, ...rest } = existing
          this.#store.saveChannelOverride(channelId, Object.keys(rest).length > 0 ? rest : null, nowMs)
          return await this.#deliverText(route, '已恢复使用账号默认模型。', signal)
        }
        const slash = arg.indexOf('/')
        if (slash <= 0 || slash === arg.length - 1) {
          return await this.#deliverText(route, '用法：`/model provider/model` 或 `/model reset`。', signal)
        }
        const provider = arg.slice(0, slash)
        const model = arg.slice(slash + 1)
        const nextOverride = validateChannelOverride({
          ...existing,
          provider,
          model,
        })
        this.#store.saveChannelOverride(channelId, nextOverride, nowMs)
        return await this.#deliverText(route, `已切换当前频道模型为 \`${provider}/${model}\`。`, signal)
      }
    }
  }

  async #openProgressCard(
    route: { channel_id: string; channel_type: ChannelType },
    reasoningId: string,
    account: AccountRecord,
    detailLevel: ProgressDetail,
    signal: AbortSignal,
  ): Promise<{ messageId?: string; seq: number; deduper: ProgressFrameDeduper; lastEditMs: number }> {
    const deduper = new ProgressFrameDeduper()
    if (account.progress === 'off') return { seq: 0, deduper, lastEditMs: 0 }

    if (account.progress === 'typing' || !this.wafState.canSendCard()) {
      await this.#api.typing(route, signal).catch(() => {})
      return { seq: 0, deduper, lastEditMs: 0 }
    }

    const mode = this.wafState.profile === 'compact' ? 'compact' : 'display'
    const frame = renderProgressFrame({
      mode,
      reasoningId,
      phase: 'running',
      seconds: 0,
      detailLevel,
      expansion: account.progressExpansion,
    })
    deduper.evaluate(frame)
    try {
      const messageId = await this.#api.progressCard(route, frame as unknown as Record<string, unknown>, signal)
      this.#onCardOpened?.(messageId)
      return { messageId, seq: 1, deduper, lastEditMs: this.#now() }
    } catch (error) {
      const decision = this.recordCardError(error)
      if (decision.reason === 'official_business_403') {
        this.#log('progress_card_official_403_fail_closed')
      }
      await this.#api.typing(route, signal).catch(() => {})
      return { seq: 0, deduper, lastEditMs: 0 }
    }
  }

  async #updateProgressCard(
    route: { channel_id: string; channel_type: ChannelType },
    progress: { messageId?: string; seq: number; deduper: ProgressFrameDeduper; lastEditMs: number },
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
    if (!progress.messageId) {
      if (account.progress !== 'off' && !isTerminal) {
        await this.#api.typing(route, signal).catch(() => {})
      }
      return
    }
    if (!this.wafState.canSendCard()) return

    const nowMs = this.#now()
    if (!isTerminal && progress.lastEditMs > 0 && nowMs - progress.lastEditMs < 1200) {
      return
    }

    const mode = this.wafState.profile === 'compact' ? 'compact' : 'display'
    const frame = renderProgressFrame({
      mode,
      reasoningId,
      phase,
      seconds: Math.max(0, Math.floor((nowMs - startMs) / 1000)),
      expansion: extras.expansion ?? account.progressExpansion,
      ...extras,
    })
    const evalResult = progress.deduper.evaluate(frame)
    if (!evalResult.changed) return

    progress.seq += 1
    progress.lastEditMs = nowMs
    try {
      await this.#api.editProgress(
        route,
        progress.messageId,
        frame as unknown as Record<string, unknown>,
        progress.seq,
        !isTerminal,
        signal,
      )
    } catch (error) {
      this.recordCardError(error)
    }
    if (isTerminal) {
      this.#onCardClosed?.(progress.messageId)
    }
  }

  async execute(job: JobRow, externalSignal: AbortSignal): Promise<void> {
    const startMs = this.#now()
    const account = this.#getAccount()
    const botConfig = this.#getBotConfig()
    const channelId = job.channel_id ?? job.sender
    const route = { channel_id: channelId, channel_type: job.channel_type }
    const routeId = `${job.channel_type}:${channelId}`
    const convKey = conversationKey(job.channel_type, channelId)
    const meta = parseJobMetadata(job.metadata)

    const turnFsm = new DshTurnFSM('acquiring')
    const controller = new AbortController()
    const combinedSignal = AbortSignal.any([externalSignal, controller.signal])
    const unregister = this.#registerController(routeId, controller)
    const turnHandle = this.#telemetry.beginTurn(startMs)
    const reasoningId = randomUUID()
    let progress: { messageId?: string; seq: number; deduper: ProgressFrameDeduper; lastEditMs: number } = {
      seq: 0,
      deduper: new ProgressFrameDeduper(),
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
    const toolOrder: string[] = []
    const getTimeline = (): ProgressTimelineEntry[] =>
      toolOrder.map((id) => toolMap.get(id)).filter((item): item is ProgressTimelineEntry => item !== undefined)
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
      toolTimeline: getTimeline(),
      deliverableNames: deliverableNames.length > 0 ? deliverableNames : undefined,
      backgroundNote,
      calls: toolCalls,
      waiting: waitingQuestion,
      approval: waitingApproval,
    })

    const markReview = (issue: string): void => {
      this.#store.reviewJob(job.seq, issue)
      const count = this.#store.listReviewJobs({ limit: 200 }).length
      this.#telemetry.setReviewCount(count, this.#now())
      this.#onReviewChanged?.(count)
    }

    try {
      // 1. Live admission check (uncached authoritative check).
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
      if (!allowed) {
        this.#store.ignoreJob(job.seq, 'admission_denied')
        turnHandle.finish('stopped', this.#now())
        this.#onMetricsChanged?.()
        return
      }

      // 2. Check safe slash commands (including queue-bypassing /stop, clean /new, /compact).
      const cmd = this.#resolveCommand(job, meta, account)
      if (cmd.command) {
        this.#store.markJobRunning(job.seq, job.session_id)
        const resultId = await this.#runSlashCommand(cmd.command, cmd.arg, job, account, convKey, channelId, combinedSignal)
        this.#store.markJobSent(job.seq, resultId)
        turnHandle.markTtft(this.#now())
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
              rawAttachments.map((att) =>
                downloadAttachment(mediaCfg, att, combinedSignal)
                  .then((dl) => ({ ...dl, kind: att.kind }))
                  .catch(() => null),
              ),
            ).then((items) => items.filter((x): x is NonNullable<typeof x> => x !== null))
          : Promise.resolve([]),
        this.#api.readReceipt(route, job.message_id, combinedSignal).catch(() => undefined),
      ])

      // 5. Opt-in autoTranscribeVoice (User Bot + allowFiles, fallback to DshHost.transcribeAudio).
      let promptText = job.input
      if (
        effectiveConfig.autoTranscribeVoice
        && account.botKind === 'user'
        && account.allowFiles
        && downloadedAttachments.length > 0
      ) {
        const audioItems = downloadedAttachments.filter((item) => item.kind === 'audio' || item.mime.startsWith('audio/'))
        const transcripts: string[] = []
        for (const audio of audioItems) {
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
            text = (await this.#dsh.transcribeAudio(
              { bytes: audio.bytes, mime: audio.mime, name: audio.name },
              combinedSignal,
            )).trim()
          }
          if (text) transcripts.push(text)
        }
        if (transcripts.length > 0) {
          promptText = `${promptText ? `${promptText}\n\n` : ''}[语音转写]\n${transcripts.join('\n')}`
        }
      }

      // 6. Acquire session & mark job running.
      let sessionRef = this.#store.session(convKey, account.idleMinutes, startMs, false)
      this.#store.markJobRunning(job.seq, sessionRef.session_id)
      this.#onConversationChanged?.(sessionRef.session_id, {
        channelType: job.channel_type,
        channelId,
        state: 'running',
      })
      turnFsm.send('claim')

      // 7. Open progress card (label: '正在处理').
      progress = await this.#openProgressCard(route, reasoningId, account, progressDetail, combinedSignal)

      // 8. Run DSH turn with streaming stage updates & live progress heartbeat.
      let markedTtft = false
      const pushLiveProgress = (): void => {
        if (!progress.messageId || combinedSignal.aborted) return
        void this.#updateProgressCard(route, progress, reasoningId, account, currentPhase, startMs, liveExtras(), combinedSignal)
      }
      if (progress.messageId && progressDetail !== 'minimal') {
        progressTicker = setInterval(pushLiveProgress, 2500)
        progressTicker.unref?.()
      }

      const ownerUid = botConfig.ownerUid ?? this.#ownerUid
      const toolsAuthorized = account.toolScope === 'admitted'
        ? true
        : account.toolScope === 'owner'
          ? Boolean(ownerUid && job.sender === ownerUid)
          : job.channel_type === 1
      const toolsAllowed = account.permission !== 'text-only' && toolsAuthorized
      const mountedTools = this.#channelApi.buildToolSpecs(route, job.sender)
      const channelNamesMap = this.#store.navigationNamesMap()
      const routeName = channelNamesMap.get(`${job.channel_type}:${channelId}`)

      const runTurn = async (ref: typeof sessionRef): Promise<string> =>
        this.#dsh.run(
          { session_id: ref.session_id, created: ref.created === 1 },
          promptText,
          async () => {
            this.#store.sessionCreated(convKey, ref.session_id)
          },
          combinedSignal,
          rulesDocs.length > 0 ? rulesDocs : undefined,
          (stage) => {
            if (!markedTtft && (stage === 'running' || stage === 'responding')) {
              markedTtft = true
              ttftMs = Math.max(1, this.#now() - startMs)
              turnHandle.markTtft(this.#now())
            }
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
            authorizeTools: () => account.permission !== 'text-only' && toolsAuthorized,
            ...(account.permission !== 'text-only' && toolsAuthorized
              ? { approval: { runId: job.message_id, requester: job.sender } }
              : {}),
            ...(mountedTools.specs.length > 0
              ? {
                  channelTools: {
                    specs: mountedTools.specs,
                    guidance: mountedTools.guidance,
                    execute: async (toolName, args, toolSignal) => {
                      const opName = mountedTools.opByToolName.get(toolName)
                      if (!opName) throw new Error('unknown_channel_tool')
                      const verifyLive = (s: AbortSignal) => this.#api.verifyLiveAccess(
                        botConfig,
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
                          if (!account.allowFiles) throw new Error('files_disabled')
                          await authorize()
                          const file = await readDeliverable(account.cwd, relPath, s)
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
                        richtextActive: () => !combinedSignal.aborted,
                        authorizeRichtext: verifyLive,
                        registryActive: () => !combinedSignal.aborted,
                        authorizeRegistry: verifyLive,
                        authorizeSharedSend: () => !combinedSignal.aborted && toolsAuthorized,
                      })
                    },
                  },
                }
              : {}),
            ...(Array.isArray(meta.parts) && meta.parts.length > 0
              ? { order: meta.parts as readonly { readonly media?: number; readonly quoted?: boolean; readonly text?: string }[] }
              : {}),
            channelConfig: {
              ...(effectiveConfig.provider && effectiveConfig.model
                ? { provider: effectiveConfig.provider, model: effectiveConfig.model, reasoningEffort: effectiveConfig.reasoningEffort }
                : {}),
              ...(effectiveConfig.agentPreset ? { agentPreset: effectiveConfig.agentPreset } : {}),
              ...(effectiveConfig.soul ? { soul: effectiveConfig.soul } : {}),
            },
            channelContext: recentResult.rows.length > 0 ? { messages: recentResult.rows } : undefined,
            attachments: downloadedAttachments.map((item) => ({ bytes: item.bytes, name: item.name, mime: item.mime })),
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
              deliverableNames = deliverables.map((p) => p.split(/[\\/]/).pop() || p)
            },
            onStream: (info) => {
              if (info.kind === 'thinking') {
                if (thinkingStartMs === undefined) thinkingStartMs = this.#now()
                thinkingChars = info.chars
              } else {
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
                if (!toolMap.has(item.callId)) toolOrder.push(item.callId)
                toolMap.set(item.callId, {
                  toolName: item.toolName,
                  label: activeToolLabel,
                  ...(item.target ? { target: item.target } : {}),
                  status: 'active',
                })
              } else if (item.kind === 'tool_end') {
                activeTools = Math.max(0, activeTools - 1)
                const existing = toolMap.get(item.callId)
                if (!existing) toolOrder.push(item.callId)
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
                () => !combinedSignal.aborted,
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
        if (err instanceof Error && err.message === 'session_missing') {
          sessionRef = this.#store.session(convKey, 0, this.#now(), true)
          this.#store.markJobRunning(job.seq, sessionRef.session_id)
          this.#onConversationChanged?.(sessionRef.session_id, {
            channelType: job.channel_type,
            channelId,
            state: 'running',
          })
          replyText = await runTurn(sessionRef)
        } else {
          throw err
        }
      }

      turnHandle.markTtft(this.#now())
      turnFsm.send('commit')
      this.#store.markJobReady(job.seq, replyText)

      // 9. Live delivery re-authorization before sending outbound reply.
      const stillAllowed = await this.#api.verifyLiveAccess(
        botConfig,
        {
          sender: job.sender,
          channel_type: job.channel_type,
          channel_id: channelId,
          ambient: job.ambient === 1,
          message_id: job.message_id,
        },
        combinedSignal,
      )
      if (!stillAllowed) {
        this.#store.ignoreJob(job.seq, 'delivery_access_revoked')
        await this.#updateProgressCard(route, progress, reasoningId, account, 'stopped', startMs, {
          calls: toolCalls,
          detail: '发送前权限校验未通过',
        }, combinedSignal)
        turnHandle.finish('stopped', this.#now())
        this.#onMetricsChanged?.()
        return
      }

      // 10. Prepare deliverables & compose rich media plan (type 14 multi-image + text).
      stopProgressTicker()
      currentPhase = 'delivering'
      await this.#updateProgressCard(route, progress, reasoningId, account, 'delivering', startMs, liveExtras(), combinedSignal)

      const failedDeliverables: string[] = []
      let preparedFiles: Array<{
        name: string
        mime: string
        url: string
        size: number
        width?: number
        height?: number
        type: number
      }> = []
      if (deliverables.length > 0 && !account.allowFiles) {
        this.#log('deliverables_blocked_files_disabled')
      } else if (account.allowFiles && deliverables.length > 0) {
        const results = await Promise.all(
          deliverables.map(async (relPath) => {
            try {
              const file = await readDeliverable(account.cwd, relPath, combinedSignal)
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
            } catch (err) {
              const reason = err instanceof Error ? err.message : 'unknown'
              this.#log(`deliverable_failed:${relPath.split(/[\\/]/).pop() || 'file'}:${reason}`)
              failedDeliverables.push(relPath.split(/[\\/]/).pop() || relPath)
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
        finalReplyText = `已发送文件：${preparedFiles.map((f) => f.name).join('、')}`
      }
      if (deliverables.length > 0 && !account.allowFiles) {
        finalReplyText = `${finalReplyText}\n\n（注：当前账号未启用文件附件收发，请在工作台开启「允许收发文件附件」。）`
      } else if (failedDeliverables.length > 0 && preparedFiles.length === 0) {
        finalReplyText = `${finalReplyText}\n\n（注：文件未能成功读取或上传：${failedDeliverables.join('、')}，请检查工作区路径与文件权限。）`
      }
      const mentioned = finalMentions(finalReplyText, members)
      const plan = composeRichMediaPlan(mentioned.text, preparedFiles)

      this.#store.markJobSending(job.seq)
      let sentId = ''
      try {
        if (plan.mode === 'richtext' && plan.images.length > 0) {
          const richPayload = buildRichTextPayload(
            plan.text,
            plan.images.map((img) => ({
              url: String(img.url ?? ''),
              width: Number(img.width ?? 1),
              height: Number(img.height ?? 1),
              ...(img.name ? { name: String(img.name) } : {}),
              ...(typeof img.size === 'number' ? { size: img.size } : {}),
            })),
          )
          sentId = await this.#api.sendPayload(route, richPayload as unknown as Record<string, unknown>, combinedSignal)
          for (const file of plan.files) {
            await this.#api.sendPayload(route, {
              type: 8,
              url: file.url,
              name: file.name,
              size: file.size,
            }, combinedSignal)
          }
        } else {
          sentId = await this.#deliverText(route, plan.text || replyText, combinedSignal, mentioned.mention)
          for (const item of [...plan.images, ...plan.files]) {
            await this.#api.sendPayload(route, {
              type: item['type'] === 2 ? 2 : 8,
              url: item.url,
              name: item.name,
              size: item.size,
            }, combinedSignal)
          }
        }
      } catch (sendError) {
        if (sendError instanceof OctoError && sendError.status === 429) {
          this.#telemetry.recordRateLimited429(this.#now())
        }
        markReview('send_unconfirmed')
        await this.#updateProgressCard(route, progress, reasoningId, account, 'error', startMs, {
          calls: toolCalls,
          detail: '回复发送未确认，已进入复核队列',
        }, combinedSignal)
        turnHandle.finish('failed', this.#now())
        this.#onMetricsChanged?.()
        return
      }

      this.#store.markJobSent(job.seq, sentId)
      deliverableNames = preparedFiles.map((f) => f.name)
      await this.#updateProgressCard(route, progress, reasoningId, account, 'completed', startMs, {
        ...liveExtras(),
        files: preparedFiles.length,
      }, combinedSignal)
      turnHandle.finish('succeeded', this.#now())
      this.#onConversationChanged?.(sessionRef.session_id, {
        channelType: job.channel_type,
        channelId,
        ...(routeName ? { name: routeName } : {}),
        state: 'sent',
      })
      this.#onMetricsChanged?.()
    } catch (error) {
      if (error instanceof OctoError && error.status === 429) {
        this.#telemetry.recordRateLimited429(this.#now())
      }
      if (controller.signal.aborted || externalSignal.aborted) {
        this.#store.stopJob(job.seq)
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
        this.#log(`turn_failed: ${issue}`)
        markReview(issue)
        await this.#updateProgressCard(route, progress, reasoningId, account, 'error', startMs, {
          detail: friendlyTurnError(issue),
        }, new AbortController().signal).catch(() => {})
        turnHandle.finish('failed', this.#now())
      }
      this.#onMetricsChanged?.()
    } finally {
      stopProgressTicker()
      unregister()
    }
  }
}
