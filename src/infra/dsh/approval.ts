/**
 * Interactive one-shot Octo tool approval adapter.
 * Only exact single-option selection grants 'allowed-once'. Redacted, truncated,
 * missing, ambiguous, custom, or expired requests fail closed.
 * Zero deferred forms, zero OBO.
 */
import { randomUUID } from 'node:crypto'

export const APPROVAL_LIMITS = Object.freeze({
  waitMs: 300_000,
  pending: 8,
  calls: 64,
  argumentBytes: 16_384,
  detailChars: 900,
  detailBytes: 1400,
})

export const APPROVAL_CHOICES = Object.freeze({
  allow: '仅批准这一次',
  reject: '拒绝这次操作',
  cancel: '取消审批',
})

export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

export interface ApprovalScope {
  readonly runId: string
  readonly requester: string
  readonly sessionId: string
}

export interface ApprovalQuestion {
  readonly id: string
  readonly intent: 'approval'
  readonly header: string
  readonly question: string
  readonly detail: string
  readonly multiSelect: false
  readonly options: ReadonlyArray<{ readonly label: string }>
}

export interface ApprovalAnswerItem {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

export interface ApprovalQuestionResult {
  readonly answers?: readonly ApprovalAnswerItem[]
}

export interface ApprovalAgentLike {
  readonly id: string
  readonly session: {
    readonly id: string
    readonly header?: { readonly cwd?: string }
  }
}

export interface ApprovalRequestLike {
  readonly agent?: ApprovalAgentLike
  readonly callId?: string
  readonly toolName?: string
  readonly reason?: string
  readonly displayReason?: Record<string, string | undefined>
  readonly signal?: AbortSignal
}

export interface ApprovalAdapterOptions {
  readonly agent: ApprovalAgentLike
  readonly runId: string
  readonly requester: string
  readonly signal: AbortSignal
  readonly getTurn: () => number | undefined
  readonly authorize: (scope: ApprovalScope) => boolean
  readonly onQuestion: (
    questions: readonly ApprovalQuestion[],
    signal: AbortSignal,
    scope: ApprovalScope,
  ) => Promise<ApprovalQuestionResult | undefined>
  readonly onWaiting?: (waiting: boolean) => void
  readonly timeoutMs?: number
}

interface CallRecord {
  readonly text: string
  readonly complete: boolean
  readonly name?: string
  readonly root: string
  readonly ambiguous?: boolean
}

interface PendingEntry {
  readonly request: {
    readonly toolName?: string
    readonly reason: { text: string; complete: boolean }
    readonly directory: { text: string; complete: boolean }
    readonly callId?: string
  }
  readonly callId?: string
  readonly signal: AbortSignal
  settled: boolean
  finish: (outcome: ApprovalOutcome) => void
}

const nonempty = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256

const isToolName = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,120}$/u.test(value)

const SECRET_KEY = /password|passwd|passphrase|secret|credential|authorization|cookie|privatekey|accesskey|apikey|token/iu
const SECRET_TEXT =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:Bearer|Basic)\s+\S+|\b(?:password|passwd|passphrase|token|api[-_ ]?key|secret|authorization|cookie)\s*(?:[:=]|\s)\s*\S+|\b[a-z][a-z0-9+.-]*:\/\/[^\s/]+@|[?&](?:sig|signature|x-amz-signature|x-goog-signature)=|\b(?:sk-|bf_|app_|ba_)[a-zA-Z0-9_-]{8,}/iu
const HIDDEN = '[已隐藏敏感内容]'

function displayJson(value: unknown): { text: string; complete: boolean } {
  let nodes = 0
  let bytes = 0
  let redacted = false

  const visit = (item: unknown, depth: number): unknown => {
    if (++nodes > 512 || depth > 16) throw new Error('approval_arguments_limit')
    if (typeof item === 'string') {
      bytes += Buffer.byteLength(item, 'utf8')
      if (bytes > APPROVAL_LIMITS.argumentBytes) throw new Error('approval_arguments_limit')
      if (SECRET_TEXT.test(item)) {
        redacted = true
        return HIDDEN
      }
      return item
    }
    if (item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))) {
      return item
    }
    if (Array.isArray(item)) {
      if (item.length > 512) throw new Error('approval_arguments_limit')
      return item.map((child) => visit(child, depth + 1))
    }
    if (typeof item !== 'object' || !item) {
      throw new Error('approval_arguments_unavailable')
    }
    const proto = Object.getPrototypeOf(item)
    if (proto !== Object.prototype && proto !== null) {
      throw new Error('approval_arguments_unavailable')
    }
    const obj = item as Record<string, unknown>
    const keys = Object.keys(obj)
    if (keys.length > 512) throw new Error('approval_arguments_limit')
    const copy: Record<string, unknown> = Object.create(null)
    for (const key of keys) {
      bytes += Buffer.byteLength(key, 'utf8')
      if (bytes > APPROVAL_LIMITS.argumentBytes) throw new Error('approval_arguments_limit')
      if (SECRET_KEY.test(key.replace(/[^a-z0-9]/giu, ''))) {
        copy[key] = HIDDEN
        redacted = true
      } else {
        copy[key] = visit(obj[key], depth + 1)
      }
    }
    return copy
  }

  const text = JSON.stringify(visit(value, 0), null, 2).replace(
    /[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  )
  if (Buffer.byteLength(text, 'utf8') > APPROVAL_LIMITS.argumentBytes) {
    throw new Error('approval_arguments_limit')
  }
  return { text, complete: !redacted }
}

function argumentsOf(event: { type: string; data: Record<string, unknown> }): { text: string; complete: boolean } {
  try {
    let args = event.data['arguments']
    if (event.type === 'tool/call') {
      if (typeof args !== 'string' || !args.trim() || Buffer.byteLength(args, 'utf8') > APPROVAL_LIMITS.argumentBytes) {
        return { text: '参数缺失或超过读取上限，未展示。', complete: false }
      }
      args = JSON.parse(args) as unknown
    }
    return displayJson(args)
  } catch {
    return { text: '参数无法可靠读取，未展示。', complete: false }
  }
}

function boundedDetail(text: string): { text: string; complete: boolean } {
  if (
    Array.from(text).length <= APPROVAL_LIMITS.detailChars &&
    Buffer.byteLength(text, 'utf8') <= APPROVAL_LIMITS.detailBytes
  ) {
    return { text, complete: true }
  }
  const suffix = '\n【内容已截断；此处不能批准】'
  const budget = APPROVAL_LIMITS.detailBytes - Buffer.byteLength(suffix, 'utf8')
  const chars = APPROVAL_LIMITS.detailChars - Array.from(suffix).length
  let prefix = ''
  let bytes = 0
  let count = 0
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (bytes + size > budget || count >= chars) break
    prefix += ch
    bytes += size
    count++
  }
  return { text: prefix + suffix, complete: false }
}

function requestPresentation(request: ApprovalRequestLike, cwd: string | undefined) {
  let reason: { text: string; complete: boolean }
  let directory: { text: string; complete: boolean }
  try {
    const rawReason =
      request.displayReason?.['zh-CN'] ??
      request.displayReason?.['zh'] ??
      request.reason ??
      request.displayReason?.['en'] ??
      '宿主未提供原因'
    reason = displayJson(rawReason)
    directory = displayJson(cwd ?? '宿主未提供会话工作目录')
  } catch {
    reason = { text: '原因或工作目录无法完整展示。', complete: false }
    directory = { text: '未展示。', complete: false }
  }
  return {
    toolName: isToolName(request.toolName) ? request.toolName : undefined,
    reason,
    directory,
  }
}

function questionFor(
  record: CallRecord | undefined,
  request: PendingEntry['request'],
): { question: ApprovalQuestion; complete: boolean } {
  let complete = Boolean(record?.complete)
  const { reason, directory } = request
  const detail = boundedDetail(
    [
      `工具：${request.toolName ?? '无法核实工具名称'}`,
      `会话工作目录：${directory.text}`,
      '操作参数（JSON）：',
      record?.text ?? '未找到本轮对应的原生工具参数。',
      `申请原因：${reason.text}`,
    ].join('\n'),
  )
  complete = complete && reason.complete && directory.complete && detail.complete
  const labels = complete
    ? [APPROVAL_CHOICES.allow, APPROVAL_CHOICES.reject]
    : [APPROVAL_CHOICES.reject, APPROVAL_CHOICES.cancel]
  return {
    complete,
    question: {
      id: 'approval-' + randomUUID(),
      intent: 'approval',
      header: 'DSH 工具权限审批',
      question: complete
        ? '是否仅批准下面这一次工具调用？不授权后续调用或整个会话。跳过、取消或超时均不执行。'
        : '操作信息缺失、已脱敏或未完整展示，此处不能批准。拒绝或取消后，请在 DSH 中核对并重新发起。',
      detail: detail.text,
      multiSelect: false,
      options: labels.map((label) => ({ label })),
    },
  }
}

export class ApprovalAdapter {
  #agent: ApprovalAgentLike
  #session: ApprovalAgentLike['session']
  #scope: ApprovalScope
  #signal: AbortSignal
  #getTurn: () => number | undefined
  #authorize: (scope: ApprovalScope) => boolean
  #ask: ApprovalAdapterOptions['onQuestion']
  #waiting: (waiting: boolean) => void
  #timeout: number
  #turn: number | undefined
  #closed: ApprovalOutcome | undefined
  #calls = new Map<string, CallRecord>()
  #pending = new Set<PendingEntry>()
  #queue: PendingEntry[] = []
  #busy = false
  #abort: () => void

  constructor(options: ApprovalAdapterOptions) {
    const {
      agent,
      runId,
      requester,
      signal,
      getTurn,
      authorize,
      onQuestion,
      onWaiting = () => {},
      timeoutMs = APPROVAL_LIMITS.waitMs,
    } = options

    if (
      !agent?.session ||
      !nonempty(agent.id) ||
      agent.session.id !== agent.id ||
      !nonempty(runId) ||
      !nonempty(requester) ||
      typeof signal?.addEventListener !== 'function' ||
      typeof getTurn !== 'function' ||
      typeof authorize !== 'function' ||
      typeof onQuestion !== 'function' ||
      typeof onWaiting !== 'function' ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > APPROVAL_LIMITS.waitMs
    ) {
      throw new TypeError('invalid_approval_adapter_options')
    }

    this.#agent = agent
    this.#session = agent.session
    this.#signal = signal
    this.#getTurn = getTurn
    this.#authorize = authorize
    this.#ask = onQuestion
    this.#waiting = onWaiting
    this.#timeout = timeoutMs
    this.#scope = Object.freeze({ runId, requester, sessionId: agent.session.id })
    this.#abort = () => this.dispose()
    signal.addEventListener('abort', this.#abort, { once: true })
    if (signal.aborted) this.dispose()
  }

  #authorized(): boolean {
    try {
      const turn = this.#getTurn()
      return (
        !this.#closed &&
        !this.#signal.aborted &&
        this.#agent.session === this.#session &&
        typeof turn === 'number' &&
        Number.isSafeInteger(turn) &&
        turn >= 0 &&
        (this.#turn === undefined || this.#turn === turn) &&
        this.#authorize(this.#scope) === true
      )
    } catch {
      return false
    }
  }

  observe = (
    session: unknown,
    event: { type?: string; data?: Record<string, unknown> } | undefined,
  ): void => {
    if (session !== this.#session || this.#closed || !event?.type) return
    const data = event.data
    if (event.type === 'turn/end' && this.#turn !== undefined && data?.['turn'] === this.#turn) {
      this.dispose()
      return
    }
    if (!this.#authorized() || !data) return
    const turn = this.#getTurn()
    if (turn === undefined) return
    this.#turn ??= turn

    if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') {
      if (event.type === 'tool/result' && data['turn'] !== turn) return
      const msg = data['message'] as { toolCallId?: unknown } | undefined
      const id = event.type === 'tool/result' ? msg?.toolCallId : data['subCallId']
      for (const [key, record] of this.#calls) {
        if (key === id || record.root === id) {
          this.#calls.delete(key)
          for (const pending of this.#pending) {
            if (pending.callId === key) pending.finish('cancelled')
          }
        }
      }
      return
    }

    const isNative = event.type === 'tool/call'
    const isPtc = event.type === 'tool/ptc-dispatch-start'
    if (!isNative && !isPtc) return

    const id = isNative ? data['callId'] : data['subCallId']
    if (!nonempty(id) || (isNative && data['turn'] !== turn)) return

    if (isPtc) {
      const parentId = data['parentCallId']
      const rootId = data['rootCallId']
      const parent = typeof parentId === 'string' ? this.#calls.get(parentId) : undefined
      const root = typeof rootId === 'string' ? this.#calls.get(rootId) : undefined
      if (!parent || parent.ambiguous || parent.root !== rootId || !root || root.ambiguous) return
    }

    if (this.#calls.has(id)) {
      this.#calls.set(id, {
        root: id,
        ambiguous: true,
        complete: false,
        text: '调用标识重复，无法核实操作。',
      })
      return
    }
    if (this.#calls.size >= APPROVAL_LIMITS.calls) return

    const rootCallId = isNative ? id : String(data['rootCallId'])
    this.#calls.set(id, {
      ...argumentsOf({ type: event.type, data }),
      name: isToolName(data['name']) ? data['name'] : undefined,
      root: rootCallId,
    })
  }

  handle = async (
    request: ApprovalRequestLike | undefined,
    next: () => Promise<ApprovalOutcome> | ApprovalOutcome,
  ): Promise<ApprovalOutcome> => {
    if (request?.agent !== this.#agent || request.agent.session !== this.#session) {
      return next()
    }
    if (this.#closed) return this.#closed
    if (request.signal?.aborted || this.#signal.aborted) return 'cancelled'
    if (!this.#authorized()) return 'rejected'
    this.#turn ??= this.#getTurn()

    if (
      this.#queue.length + Number(this.#busy) >= APPROVAL_LIMITS.pending ||
      [...this.#pending].some((entry) => nonempty(request.callId) && entry.callId === request.callId)
    ) {
      return 'unavailable'
    }

    const captured: PendingEntry['request'] = {
      ...requestPresentation(request, this.#session.header?.cwd),
      ...(nonempty(request.callId) ? { callId: request.callId } : {}),
    }
    const controller = new AbortController()
    const signal = request.signal
      ? AbortSignal.any([controller.signal, request.signal, this.#signal])
      : AbortSignal.any([controller.signal, this.#signal])

    let resolveOutcome!: (outcome: ApprovalOutcome) => void
    const promise = new Promise<ApprovalOutcome>((resolve) => {
      resolveOutcome = resolve
    })

    let held = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const entry: PendingEntry = {
      request: captured,
      callId: captured.callId,
      signal,
      settled: false,
      finish: (outcome) => {
        if (entry.settled) return
        entry.settled = true
        if (timer !== undefined) clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.#pending.delete(entry)
        const idx = this.#queue.indexOf(entry)
        if (idx >= 0) this.#queue.splice(idx, 1)
        controller.abort()
        if (held) {
          try {
            this.#waiting(false)
          } catch {
            // A failed clock callback never grants approval.
          }
        }
        resolveOutcome(outcome)
      },
    }
    const abort = (): void => entry.finish('cancelled')
    this.#pending.add(entry)
    signal.addEventListener('abort', abort, { once: true })
    timer = setTimeout(abort, this.#timeout)
    try {
      held = true
      this.#waiting(true)
    } catch {
      entry.finish('unavailable')
    }
    if (signal.aborted) entry.finish('cancelled')
    if (!entry.settled) {
      this.#queue.push(entry)
      void this.#drain()
    }
    return promise
  }

  async #drain(): Promise<void> {
    if (this.#busy) return
    this.#busy = true
    try {
      while (this.#queue.length) {
        const entry = this.#queue.shift()!
        if (entry.settled) continue
        if (!this.#authorized()) {
          entry.finish(this.#closed ?? 'rejected')
          continue
        }
        const record = entry.callId ? this.#calls.get(entry.callId) : undefined
        const matching = record && isToolName(entry.request.toolName) && record.name === entry.request.toolName
        const { question, complete } = questionFor(matching ? record : undefined, entry.request)
        try {
          const result = await this.#ask([question], entry.signal, this.#scope)
          if (entry.settled) continue
          if (!this.#authorized()) {
            entry.finish(this.#closed ?? 'rejected')
            continue
          }
          const answer = result?.answers?.length === 1 ? result.answers[0] : undefined
          if (!answer || answer.id !== question.id || !Array.isArray(answer.selected) || answer.custom !== undefined) {
            entry.finish('rejected')
            continue
          }
          const selected = answer.selected.length === 1 ? answer.selected[0] : undefined
          if (selected === APPROVAL_CHOICES.reject) entry.finish('rejected')
          else if (selected === APPROVAL_CHOICES.cancel || answer.selected.length === 0) entry.finish('cancelled')
          else if (
            selected === APPROVAL_CHOICES.allow &&
            complete &&
            entry.callId !== undefined &&
            this.#calls.get(entry.callId) === record
          ) {
            entry.finish('allowed-once')
          } else {
            entry.finish('unavailable')
          }
        } catch {
          entry.finish(entry.signal.aborted ? 'cancelled' : 'unavailable')
        }
      }
    } finally {
      this.#busy = false
    }
  }

  #close(outcome: ApprovalOutcome): void {
    if (this.#closed) return
    this.#closed = outcome
    this.#signal.removeEventListener('abort', this.#abort)
    for (const entry of [...this.#pending]) entry.finish(outcome)
    this.#calls.clear()
  }

  revoke(): void {
    this.#close('rejected')
  }

  dispose(): void {
    this.#close('cancelled')
  }
}

export interface ApprovalScopedContext {
  on: (event: string, listener: (...args: unknown[]) => unknown, opts?: Record<string, unknown>) => () => void
}

export function mountApprovalAdapter(
  scoped: ApprovalScopedContext,
  options: ApprovalAdapterOptions,
): { readonly adapter: ApprovalAdapter; readonly dispose: () => void } {
  const adapter = new ApprovalAdapter(options)
  const offs: Array<() => void> = []
  const dispose = (): void => {
    adapter.dispose()
    for (const off of offs.splice(0).reverse()) off()
  }
  try {
    offs.push(
      scoped.on(
        'session/event',
        (session, event) =>
          adapter.observe(session, event as { type?: string; data?: Record<string, unknown> } | undefined),
        { global: true },
      ),
    )
    offs.push(
      scoped.on(
        'approval/request',
        (request, next) =>
          adapter.handle(
            request as ApprovalRequestLike | undefined,
            next as () => Promise<ApprovalOutcome> | ApprovalOutcome,
          ),
        { prepend: true },
      ),
    )
    offs.push(scoped.on('dispose', () => adapter.dispose()))
  } catch (error) {
    dispose()
    throw error
  }
  return { adapter, dispose }
}
