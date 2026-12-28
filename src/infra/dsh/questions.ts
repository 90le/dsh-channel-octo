/**
 * Synchronous Octo userQuestions bridge (NO deferred forms, NO OBO).
 * Delivers interactive single/multi-select and free-text questions as cards
 * with safe plain-text fallback when cards are unavailable.
 */
import { randomUUID } from 'node:crypto'

export interface QuestionOption {
  readonly label: string
  readonly description?: string
}

export interface QuestionIntentObject {
  readonly kind: 'approval' | 'plan-review'
  readonly approve?: unknown
  readonly reject?: unknown
  readonly remember?: unknown
  readonly callId?: unknown
  readonly subject?: { readonly name?: string }
  readonly display?: {
    readonly question?: Record<string, string | undefined>
    readonly detail?: Record<string, string | undefined>
  }
}

export interface UserQuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly multiSelect?: boolean
  readonly intent?: 'approval' | QuestionIntentObject
  readonly options?: readonly QuestionOption[]
}

export interface UserQuestionAnswer {
  readonly id: string
  selected: string[]
  custom?: string
}

export interface QuestionJobRef {
  readonly sender: string
  readonly session_id: string
  readonly channel_id?: string
  readonly channel_type: number
}

export interface QuestionRoute {
  readonly channel_id: string
  readonly channel_type: number
}

export interface QuestionCardBinding {
  readonly messageId: string
  readonly route: QuestionRoute
  readonly questionKey?: string
  readonly questionTitle?: string
  readonly questionSummary?: string
  readonly accountScope?: string
  readonly spaceId?: string | null
  readonly operatorUid?: string
  readonly cardNonce?: string
  readonly actionIds?: readonly string[]
  readonly choice?: { readonly id: string; readonly values: readonly string[]; readonly multi?: boolean; readonly required?: boolean } | null
  readonly inputSpecs?: readonly Record<string, unknown>[]
  readonly inputLimits?: { readonly max_input_text_bytes: number; readonly max_inputs_bytes: number }
  readonly expiresAt?: number
}

export interface QuestionBridgeApi {
  send(
    channelId: string,
    text: string,
    signal: AbortSignal,
    channelType: number,
    replyToId?: string,
  ): Promise<unknown>
  editProgress?(
    route: QuestionRoute,
    messageId: string,
    frame: { readonly title: string; readonly text: string },
    key: undefined,
    final: boolean,
    signal: AbortSignal,
  ): Promise<unknown>
}

export interface QuestionBridgeStore {
  bindCard(binding: QuestionCardBinding): void
  finishQuestionCard(messageId: string, summary: string): void
  questionFeedbackSent?(messageId: string): void
  unfinishedQuestionCards?(): readonly QuestionCardBinding[]
}

export type QuestionCardSender = (
  route: QuestionRoute & { readonly operatorUid: string },
  card: Record<string, unknown>,
  signal: AbortSignal,
  authorize: () => boolean,
) => Promise<{ readonly binding: QuestionCardBinding }>

export interface QuestionBridgeOptions {
  readonly api: QuestionBridgeApi
  readonly store: QuestionBridgeStore
  readonly sendCard?: QuestionCardSender
  readonly log?: (event: string) => void
  readonly timeoutMs?: number
}

export interface ActiveQuestion {
  readonly key: string
  readonly question: UserQuestionItem
  readonly index: number
  readonly total: number
  readonly sender: string
  readonly sessionId: string
  readonly route: QuestionRoute
  readonly signal: AbortSignal
  readonly authorize: () => boolean
  ready: boolean
  binding?: QuestionCardBinding
  summary?: string
  resolve: (value: UserQuestionAnswer) => void
  reject: (reason: unknown) => void
}

export interface QuestionCardAction {
  readonly actionId?: string
  readonly values?: Record<string, unknown>
}

const DEFAULT_QUESTION_TIMEOUT_MS = 15 * 60_000
const ANSWER_TOKENS = /[,，、;；\s]+/u

function cut(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  return Array.from(value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim())
    .slice(0, max)
    .join('')
}

function localizedText(map: Record<string, string | undefined> | undefined): string | undefined {
  if (!map || typeof map !== 'object') return undefined
  return map['zh-CN'] ?? map['zh'] ?? map['en']
}

function splitSegments(text: string, maxChars: number): string[] {
  const out: string[] = []
  let rest = text
  while (rest.length > 0) {
    out.push(rest.slice(0, maxChars))
    rest = rest.slice(maxChars)
  }
  return out
}

function hasAccess(authorize: () => boolean): boolean {
  try {
    return authorize() === true
  } catch {
    return false
  }
}

function checkAccess(authorize: () => boolean): void {
  if (!hasAccess(authorize)) throw new Error('octo_access_denied')
}

function parseAnswer(question: UserQuestionItem, input: string): UserQuestionAnswer {
  const options = question.options ?? []
  const text = cut(input, 1500)
  const result: UserQuestionAnswer = { id: question.id, selected: [] }
  if (/^(跳过|skip)$/iu.test(text)) return result

  const matchOne = (value: string): string | undefined =>
    /^\d{1,2}$/u.test(value)
      ? options[Number(value) - 1]?.label
      : options.find((item) => item.label === value)?.label

  const matched = matchOne(text)
  if (matched) {
    result.selected.push(matched)
  } else if (question.multiSelect && /^[\d,，、;；\s]+$/u.test(text)) {
    const labels = text.split(ANSWER_TOKENS).filter(Boolean).map(matchOne)
    if (labels.length > 0 && labels.every((l): l is string => l !== undefined)) {
      result.selected = [...new Set(labels)]
    } else {
      result.custom = text
    }
  } else {
    result.custom = text
  }
  return result
}

function normalizeIntent(intent: UserQuestionItem['intent']): QuestionIntentObject | undefined {
  if (intent === 'approval') return { kind: 'approval' }
  if (!intent || typeof intent !== 'object') return undefined
  if (intent.kind === 'plan-review' || intent.kind === 'approval') return intent
  return undefined
}

function presentation(
  question: UserQuestionItem,
  index: number,
  total: number,
  detailOverride?: string,
): { title: string; text: string } {
  const options = question.options ?? []
  const intent = normalizeIntent(question.intent)
  const prefix = total > 1 ? `（${index + 1}/${total}）` : ''
  const titleBase =
    intent?.kind === 'plan-review'
      ? '等待你审批方案'
      : intent?.kind === 'approval'
        ? intent.subject?.name
          ? `等待批准：${cut(intent.subject.name, 40)}`
          : '等待你的批准'
        : '等待你的回答'
  const title = titleBase + prefix
  const questionText =
    (intent?.kind === 'approval' && localizedText(intent.display?.question)) || question.question
  const detailSource =
    detailOverride !== undefined
      ? detailOverride
      : (intent?.kind === 'approval' && localizedText(intent.display?.detail)) || question.detail
  const prompt = [cut(question.header, 45), cut(questionText, 240), cut(detailSource, 900)].filter(Boolean)
  const labels = options.map(
    (option, i) =>
      `${i + 1}. ${cut(option.label, 75)}${option.description ? ` — ${cut(option.description, 90)}` : ''}`,
  )
  const help =
    intent?.kind === 'approval'
      ? '请选择批准或拒绝（也可回复序号）。'
      : intent?.kind === 'plan-review'
        ? '请确认是否批准上述方案（也可回复序号）。'
        : question.multiSelect
          ? '回复选项序号（多选用逗号分隔）、自定义补充答案或「跳过」。'
          : '直接回复选项序号、自定义补充答案或「跳过」。'
  return { title, text: [...prompt, ...labels, help].join('\n') }
}

/**
 * Synchronous user-questions bridge for DshHost.
 * Supports multi-question ask, option/number/free-text/skip replies, and
 * interactive card fallback to plain text. Never supports deferred forms or OBO.
 */
export class QuestionBridge {
  // One batch owns a scheduler lane until its last receipt finishes. Text
  // replies have no session or question id, so a second owner would be ambiguous.
  readonly #byRoute = new Map<string, ActiveQuestion>()
  #api: QuestionBridgeApi
  #store: QuestionBridgeStore
  #sendCard: QuestionCardSender | undefined
  #log: (event: string) => void
  #timeoutMs: number

  constructor(options: QuestionBridgeOptions) {
    this.#api = options.api
    this.#store = options.store
    this.#sendCard = options.sendCard
    this.#log = options.log ?? (() => {})
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_QUESTION_TIMEOUT_MS
  }

  /** Compatibility for callers with a single outstanding question. */
  get current(): ActiveQuestion | undefined {
    return this.#byRoute.size === 1 ? this.#byRoute.values().next().value : undefined
  }

  #canAnswer(current: ActiveQuestion): boolean {
    const { channel_type, channel_id } = current.route
    if (!current.ready || current.signal.aborted || this.#byRoute.get(`${channel_type}:${channel_id}`) !== current) return false
    return hasAccess(current.authorize)
  }

  async closeCard(
    binding: QuestionCardBinding | undefined,
    summary: string,
    signal?: AbortSignal,
    authorize: () => boolean = () => true,
  ): Promise<boolean> {
    if (!binding?.questionKey) return false
    this.#store.finishQuestionCard(binding.messageId, summary)
    if (signal?.aborted || !hasAccess(authorize)) return false
    try {
      const requestSignal = signal ?? new AbortController().signal
      let edited = false
      if (this.#api.editProgress) {
        const title = binding.questionTitle
          ?.replace('等待你的回答', '提问回执')
          .replace('等待你的批准', '审批回执')
          .replace('等待你审批方案', '方案审批回执') ?? '提问回执'
        try {
          await this.#api.editProgress(binding.route, binding.messageId, { title, text: summary }, undefined, false, requestSignal)
          edited = true
        } catch (error) {
          // Only a definite capability failure permits switching to a second delivery.
          if ((error as { code?: string })?.code !== 'card_profile_unavailable') throw error
        }
      }
      if (!edited) {
        if (requestSignal.aborted || !hasAccess(authorize)) return false
        await this.#api.send(binding.route.channel_id, summary, requestSignal, binding.route.channel_type, binding.messageId)
      }
      this.#store.questionFeedbackSent?.(binding.messageId)
      return true
    } catch {
      this.#log('question_feedback_unconfirmed')
      return false
    }
  }

  async closeInterrupted(signal: AbortSignal): Promise<void> {
    for (const binding of this.#store.unfinishedQuestionCards?.() ?? []) {
      if (signal.aborted) return
      await this.closeCard(
        binding,
        binding.questionSummary ??
          '服务已重新连接，上次提问的等待已结束。这张旧卡片不能继续提交，请重新发起提问。',
        signal,
      )
    }
  }

  async ask(
    questions: readonly UserQuestionItem[],
    job: QuestionJobRef,
    signal: AbortSignal,
    onWaiting: (waiting: boolean) => void = () => {},
    authorize: () => boolean = () => true,
  ): Promise<{ answers: UserQuestionAnswer[] }> {
    checkAccess(authorize)
    const route: QuestionRoute = {
      channel_id: job.channel_id ?? job.sender,
      channel_type: job.channel_type,
    }
    const routeId = `${route.channel_type}:${route.channel_id}`
    if (
      this.#byRoute.has(routeId) ||
      !Array.isArray(questions) ||
      !questions.length ||
      questions.length > 8 ||
      questions.some(
        (q) =>
          typeof q?.id !== 'string' ||
          typeof q.question !== 'string' ||
          (q.options !== undefined &&
            (!Array.isArray(q.options) ||
              q.options.length > 12 ||
              q.options.some((item: QuestionOption) => typeof item?.label !== 'string'))),
      )
    ) {
      throw new Error('octo_question_invalid')
    }

    const answers: UserQuestionAnswer[] = []
    const batchSignal = AbortSignal.any([signal, AbortSignal.timeout(this.#timeoutMs)])
    try {
      for (const [index, question] of questions.entries()) {
        batchSignal.throwIfAborted()
        checkAccess(authorize)
        let resolveAnswer!: (value: UserQuestionAnswer) => void
        let rejectAnswer!: (reason: unknown) => void
        const promise = new Promise<UserQuestionAnswer>((resolve, reject) => {
          resolveAnswer = resolve
          rejectAnswer = reject
        })
        void promise.catch(() => {})
        const onAbort = (): void => rejectAnswer(batchSignal.reason)
        batchSignal.addEventListener('abort', onAbort, { once: true })

        const key = randomUUID()
        const active: ActiveQuestion = {
          key,
          question,
          index,
          total: questions.length,
          sender: job.sender,
          sessionId: job.session_id,
          route,
          signal: batchSignal,
          authorize,
          ready: false,
          resolve: resolveAnswer,
          reject: rejectAnswer,
        }
        this.#byRoute.set(routeId, active)

        try {
          if (index === 0) onWaiting(true)
          const intent = normalizeIntent(question.intent)
          const rawDetail =
            (intent?.kind === 'approval' && localizedText(intent.display?.detail)) || question.detail || ''
          const isLongDetail =
            Array.from(rawDetail).length > 900 || Buffer.byteLength(rawDetail, 'utf8') > 1500
          let detailOverride: string | undefined

          // Security approvals MUST fail closed if detail would be truncated.
          if (intent?.kind === 'approval' && isLongDetail) {
            throw new Error('octo_question_review_too_long')
          }
          if (intent?.kind === 'plan-review' && isLongDetail) {
            for (const segment of splitSegments(rawDetail, 1500)) {
              checkAccess(authorize)
              await this.#api.send(route.channel_id, segment, batchSignal, route.channel_type)
            }
            detailOverride = '完整方案已发送在上方消息中，请确认是否批准执行。'
          }

          const { title, text } = presentation(question, index, questions.length, detailOverride)
          let sent = false
          const options = question.options ?? []

          if (
            this.#sendCard &&
            (options.length >= 2 || options.length === 0) &&
            options.length <= 12 &&
            Buffer.byteLength(text, 'utf8') <= 2048 &&
            options.every((row: QuestionOption) => row.label && Buffer.byteLength(row.label, 'utf8') <= 100)
          ) {
            try {
              const choices = options.map((row: QuestionOption, i: number) => ({ title: row.label, value: `q${i + 1}` }))
              const isApproval = intent?.kind === 'approval'
              const isPlanReview = intent?.kind === 'plan-review'
              const fields = isApproval
                ? { choice: { id: 'selection', label: '请选择审批决定', options: choices, required: true } }
                : options.length === 0
                  ? {
                      inputs: [
                        { kind: 'text', id: 'response', label: '输入你的回答', placeholder: '请在此输入…', required: true },
                      ],
                    }
                  : {
                      inputs: [
                        {
                          kind: 'choice',
                          id: 'selection',
                          label: question.multiSelect ? '选择一个或多个选项' : '选择一个选项',
                          multi: Boolean(question.multiSelect),
                          required: false,
                          options: choices,
                        },
                        {
                          kind: 'text',
                          id: 'custom',
                          label: '或自定义输入 / 补充说明（可选）',
                          placeholder: '直接输入你的想法、自定义文案或补充要求…',
                          required: false,
                        },
                      ],
                    }
              const actions = isApproval
                ? [{ id: 'answer', label: '确认审批' }]
                : isPlanReview
                  ? [{ id: 'answer', label: '提交确认' }]
                  : [{ id: 'answer', label: '提交回答' }, { id: 'skip', label: '跳过' }]
              const result = await this.#sendCard(
                { ...route, operatorUid: active.sender },
                { title, text, actions, ...fields },
                batchSignal,
                authorize,
              )
              active.binding = { ...result.binding, questionKey: key, questionTitle: title }
              this.#store.bindCard(active.binding)
              sent = true
            } catch (error) {
              const err = error as { code?: string; cardNotSent?: boolean }
              if (err?.code !== 'card_profile_unavailable' && !err?.cardNotSent) throw error
              if (!batchSignal.aborted) this.#log('question_card_fallback')
            }
          }

          if (!sent) {
            for (const segment of splitSegments(`${title}\n${text}`, 1500)) {
              checkAccess(authorize)
              await this.#api.send(route.channel_id, segment, batchSignal, route.channel_type)
            }
          }

          batchSignal.throwIfAborted()
          checkAccess(authorize)
          active.ready = true
          const answer = await promise
          batchSignal.throwIfAborted()
          checkAccess(authorize)
          answers.push(answer)
        } finally {
          batchSignal.removeEventListener('abort', onAbort)
          active.ready = false
          if (active.binding) {
            await this.closeCard(
              active.binding,
              active.summary ?? '本次提问已结束，未收到完整答案。请重新发起提问；旧卡片不能继续提交。',
              signal,
              authorize,
            )
          }
        }
      }
      signal.throwIfAborted()
      checkAccess(authorize)
      return { answers }
    } finally {
      this.#byRoute.delete(routeId)
      onWaiting(false)
    }
  }

  match(target: { sender: string; channelId: string; channelType: number }): ActiveQuestion | undefined {
    const current = this.#byRoute.get(`${target.channelType}:${target.channelId}`)
    return current?.ready && !current.signal.aborted && target.sender === current.sender ? current : undefined
  }

  text(current: ActiveQuestion, input: string): boolean {
    if (!this.#canAnswer(current)) return false
    current.ready = false
    const result = parseAnswer(current.question, input)
    current.summary =
      `已收到第 ${current.index + 1}/${current.total} 题的答案。` +
      (current.index + 1 < current.total ? '请继续回答下一张提问卡。' : '答案已提交，正在继续处理。') +
      '\n' +
      (result.selected.length
        ? `已选择：${result.selected.join('、')}`
        : result.custom
          ? '自定义答案已记录。'
          : '已跳过。')
    current.resolve(result)
    return true
  }

  async rejectCard(current: ActiveQuestion): Promise<void> {
    if (!current.binding || !this.#canAnswer(current)) return
    const binding = current.binding
    current.binding = undefined
    const acknowledged = await this.closeCard(
      binding,
      '本次卡片答案格式无效，尚未提交。请按随后提示直接回复文字；仍在等待你的答案。',
      current.signal,
      current.authorize,
    )
    if (!acknowledged) return
    const { text } = presentation(current.question, current.index, current.total)
    for (const segment of splitSegments(text, 1500)) {
      if (!this.#canAnswer(current)) return
      await this.#api.send(current.route.channel_id, segment, current.signal, current.route.channel_type)
    }
  }

  card(current: ActiveQuestion | undefined, key: string, choice?: string, action?: QuestionCardAction): boolean {
    if (!current?.binding || current.key !== key || !this.#canAnswer(current)) return false
    const intent = normalizeIntent(current.question.intent)
    const isApproval = intent?.kind === 'approval'

    // Skip button on non-approval questions resolves with empty selection.
    if (action?.actionId === 'skip') {
      if (isApproval) return false
      return this.text(current, '跳过')
    }

    const options = current.question.options ?? []
    const labelFor = (code: string): string | undefined => {
      if (!/^q\d{1,2}$/u.test(code)) return undefined
      return options[Number(code.slice(1)) - 1]?.label
    }

    if (action?.values && typeof action.values === 'object') {
      if (isApproval && (action.values['custom'] !== undefined || action.values['response'] !== undefined)) {
        return false
      }
      const responseText = action.values['response']
      if (typeof responseText === 'string' && responseText.trim()) {
        if (isApproval) return false
        return this.text(current, responseText)
      }

      const rawSel = action.values['selection']
      const rawCustom = !isApproval && typeof action.values['custom'] === 'string'
        ? cut(action.values['custom'], 1500)
        : ''
      const selectedCodes = Array.isArray(rawSel)
        ? rawSel.filter((v): v is string => typeof v === 'string' && /^q\d{1,2}$/u.test(v))
        : typeof rawSel === 'string' && /^q\d{1,2}$/u.test(rawSel)
          ? [rawSel]
          : choice && /^q\d{1,2}$/u.test(choice)
            ? [choice]
            : []
      const selectedLabels = [...new Set(selectedCodes.map(labelFor).filter((l): l is string => l !== undefined))]

      if (selectedLabels.length > 0 || rawCustom) {
        if (isApproval && (rawCustom || selectedLabels.length !== 1)) return false
        current.ready = false
        const answer: UserQuestionAnswer = {
          id: current.question.id,
          selected: selectedLabels,
          ...(rawCustom ? { custom: rawCustom } : {}),
        }
        const parts: string[] = []
        if (selectedLabels.length > 0) parts.push(`已选择：${selectedLabels.join('、')}`)
        if (rawCustom) parts.push('自定义补充已记录。')
        current.summary =
          `已收到第 ${current.index + 1}/${current.total} 题的答案。` +
          (current.index + 1 < current.total ? '请继续回答下一张提问卡。' : '答案已提交，正在继续处理。') +
          '\n' +
          parts.join(' ')
        current.resolve(answer)
        return true
      }
      return false
    }

    if (!choice || !/^q\d{1,2}$/u.test(choice)) return false
    return this.text(current, choice.slice(1))
  }
}
