/**
 * Strict-TS DshHost orchestrator for DSH >= 0.3.0 (0.3.x / 0.4.x+).
 * Preserves all Web-owned writer isolation guarantees:
 * - Never mutates a Web-owned writer's permissions
 * - Never forwards Web replies to Octo
 * - Never injects duplicate AGENTS.md
 * - Injects SOUL.md only on Octo turns
 * - Uses native agentPresets.defaultId || 'standard' (never 'octo-text')
 */
import { createHash, randomUUID } from 'node:crypto'
import type { DshRuntimeServices, HostCapabilities, TimeoutMs } from '../../contracts/index.ts'
import { ApprovalAdapter, mountApprovalAdapter, type ApprovalQuestion, type ApprovalQuestionResult, type ApprovalScope } from './approval.ts'
import { probeHostCapabilities, resolveAgentPreset } from './capabilities.ts'
import { prepareInput, resolveOctoQuoteOrder, type AttachmentInput, type OrderPart, type ResolvedQuote } from './media.ts'
import { RunClock } from './run-clock.ts'
import { RunContinuations, type ContinuationAgentLike, type ContinuationContextLike, type ContinuationMessageLike } from './run-continuations.ts'
import { RunInbox, type IsolatedAgentLike, type RunInboxContextLike } from './run-inbox.ts'
import { sessionExists, type SessionExistsOptions } from './session-state.ts'
import {
  buildTurnSnapshot,
  createProgressEvents,
  mountChannelTools,
  OCTO_STOP,
  ruleContext,
  ruleSection,
  type ChannelToolSpec,
  type ContextBudgetOptions,
  type ProgressTraceItem,
  type TurnSnapshot,
} from './turn-context.ts'
import { readInstruction } from './workspace-instructions.ts'
import { dmHistoryFrame } from './dm-history.ts'
import { HISTORY_NOTICE, projectOldDmHistory, type ArchiveSession } from './dm-archive.ts'

const DENIAL_MESSAGE = 'Octo IM sessions cannot execute tools'

const isHostContext = (message: ContinuationMessageLike | undefined): boolean =>
  message?.source?.kind === 'runtime-context' || message?.source?.kind === 'agent-instructions'

const CLASSIFIED_ERRORS = new Set([
  'session_preset_conflict',
  'session_busy',
  'prompt_discarded',
  'missing_scoped_tool_controls',
  'missing_scoped_rule_context',
  'missing_host_permission',
  'session_requires_owned_writer',
  'shared_turn_not_forwarded',
  'no_confirmed_final_text',
  'dsh_attachment_rejected',
  'dsh_attachment_storage_unavailable',
  'model_configuration_changed',
  'background_reply_pending',
])

export interface ModelProfile {
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
}

export interface DshHostProfile extends ModelProfile {
  readonly permission?: string
  readonly agentPreset?: string
}

export interface DshSessionRef {
  readonly session_id: string
  readonly created: boolean
}

export interface ChannelOverrideConfig extends ModelProfile {
  readonly agentPreset?: string
  readonly soul?: string
}

export interface DshChannelToolsInput {
  readonly specs: readonly ChannelToolSpec[]
  readonly guidance: string
  readonly waitNames?: readonly string[]
  readonly execute: (
    name: string,
    args: unknown,
    signal: AbortSignal,
    meta: { readonly policy: string; readonly effective: string },
  ) => Promise<unknown>
}

export interface DshRunExtras {
  readonly channelId?: string
  readonly channelType?: number
  readonly senderId?: string
  readonly channelConfig?: ChannelOverrideConfig
  readonly channelContext?: Record<string, unknown> & { readonly quote?: ResolvedQuote; readonly status?: string }
  readonly attachments?: readonly AttachmentInput[]
  readonly attachmentPreview?: string
  readonly order?: readonly OrderPart[]
  readonly contextBudget?: ContextBudgetOptions
  readonly onTurnSnapshot?: (snapshot: TurnSnapshot) => void
  readonly expectedModel?: { readonly policy: string; readonly effective: string }
  readonly channelTools?: DshChannelToolsInput
  readonly authorizeTools?: () => boolean
  readonly approval?: { readonly runId: string; readonly requester: string }
  readonly onApprovalControl?: (revoke: (() => void) | undefined) => void
  readonly onQuestion?: (
    questions: readonly ApprovalQuestion[],
    signal: AbortSignal,
    scope?: ApprovalScope,
  ) => Promise<ApprovalQuestionResult | undefined>
  readonly authorCard?: boolean
  readonly taskContext?: boolean
  readonly onDeliverables?: (paths: string[]) => void
  readonly onSteer?: (fn: ((text: string, reserve: () => void) => boolean) | undefined) => void
  readonly onTrace?: (item: ProgressTraceItem) => void
  readonly onStream?: (info: { readonly kind: 'thinking' | 'answering'; readonly chars: number }) => void
}

export interface AudioFileInput {
  readonly bytes: Uint8Array
  readonly mime?: string
  readonly name?: string
}

export interface CompactionResult {
  readonly ok: boolean
  readonly compacted?: boolean
  readonly reason?: string
  readonly result?: unknown
}

interface ScopedContextLike {
  get(name: string): unknown
  on?: (event: string, listener: (...args: unknown[]) => unknown, opts?: Record<string, unknown>) => () => void
  effect?: (fn: () => Generator<() => unknown, void, unknown>, label?: string) => () => unknown
}

interface LiveAgentLike extends IsolatedAgentLike {
  readonly id: string
  readonly ctx: ScopedContextLike
  readonly session: ArchiveSession & {
    readonly id: string
    readonly seq?: number
    readonly header?: { readonly cwd?: string; readonly parentSession?: string }
  }
  status?: string
  model?: {
    current?: () => ModelProfile | undefined
    select?: (selection: { provider: string; model: string; reasoningEffort?: string }) => void
  }
  whenIdle?: () => Promise<void>
  cancel?: (reason: { kind: string; reason?: string }, opts?: { keepInbox?: boolean }) => void
  wake?: () => void
  steer?: (message: Record<string, unknown>) => void
  followup: (message: Record<string, unknown>) => void
  runMaintenance?: (fn: (signal: AbortSignal) => Promise<unknown>) => Promise<unknown>
}

interface SttServiceLike {
  transcribe?: (input: { audio: Uint8Array; bytes: Uint8Array; mime?: string; filename?: string; signal?: AbortSignal }) => Promise<unknown>
  recognize?: (input: { audio: Uint8Array; bytes: Uint8Array; mime?: string; filename?: string; signal?: AbortSignal }) => Promise<unknown>
}

interface CompactionServiceLike {
  compactManual?: (agent: unknown, signal?: AbortSignal) => Promise<unknown>
  compactIfNeeded?: (agent: unknown, reason: string, signal?: AbortSignal) => Promise<unknown>
}

interface PermissionPresetsServiceLike {
  set?: (session: unknown, permission: string) => void
  current?: (session: unknown) => string | undefined
  readonly defaultPreset?: string
}

interface UserQuestionsServiceLike {
  answer?: (agent: unknown, callId: string, answer: unknown) => Promise<boolean> | boolean
  attachWait?: (agent: unknown, callId: string, signal: AbortSignal) => AsyncIterable<unknown>
}

interface SubagentsServiceLike {
  waitForTreeWork?: (agent: unknown) => Promise<boolean>
  waitForChildren?: (agent: unknown) => Promise<boolean>
  drainDescendants?: (agents: unknown[]) => Promise<unknown>
  drainChildren?: (agent: unknown, children: string[]) => Promise<unknown>
}

interface JobsServiceLike {
  list?: (ownerId: string) => Array<{ owner: string; status: string }>
  events?: { subscribe?: (filter: Record<string, unknown>, cb: () => void) => () => void }
}

interface ToolsServiceLike {
  restrict?: (rule: Record<string, unknown>) => () => void
  guard?: (fn: (exec: { name: string }) => string | undefined) => () => void
  presentAs?: (mode: string) => () => void
  register?: (tool: Record<string, unknown>) => () => void
}

interface SystemPromptServiceLike {
  section?: (spec: unknown) => () => void
  context?: (spec: unknown) => () => void
}

interface TurnAuthority {
  active: boolean
  mixed: boolean
  turn?: number
  requestId?: string
  approval?: ApprovalAdapter
  continuation?: RunContinuations
  traffic?: RunInbox
}

function modelIdentity(selected: ModelProfile | undefined): string {
  return createHash('sha256')
    .update(JSON.stringify([selected?.provider ?? null, selected?.model ?? null, selected?.reasoningEffort ?? null]))
    .digest('hex')
}

function waitWithSignal<T>(promise: Promise<T> | T, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason)
    Promise.resolve(promise)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
}

export class DshHost {
  readonly ctx: DshRuntimeServices
  readonly cwd: string
  readonly timeoutMs: TimeoutMs | undefined
  readonly profile: DshHostProfile
  #borrowed = new WeakMap<object, Promise<void>>()

  constructor(
    ctx: DshRuntimeServices,
    cwd: string,
    timeoutMs?: TimeoutMs,
    profile: DshHostProfile = {},
  ) {
    this.ctx = ctx
    this.cwd = cwd
    this.timeoutMs = timeoutMs
    this.profile = profile
  }

  capabilities(): HostCapabilities {
    return probeHostCapabilities(this.ctx)
  }

  exists(sessionId: string, signal?: AbortSignal, options?: SessionExistsOptions): Promise<boolean | undefined> {
    return sessionExists(this.ctx, sessionId, signal, options)
  }

  async transcribeAudio(file: AudioFileInput, signal?: AbortSignal): Promise<string> {
    if (!file?.bytes || !(file.bytes instanceof Uint8Array) || !file.bytes.byteLength) return ''
    const stt = (this.ctx.get('speechToText') ?? this.ctx.get('speech')) as SttServiceLike | undefined
    const fn =
      typeof stt?.transcribe === 'function'
        ? stt.transcribe.bind(stt)
        : typeof stt?.recognize === 'function'
          ? stt.recognize.bind(stt)
          : undefined
    if (!fn) return ''
    const result = await fn({
      audio: file.bytes,
      bytes: file.bytes,
      mime: file.mime,
      filename: file.name,
      signal,
    })
    const text =
      typeof result === 'string'
        ? result
        : (result as { text?: unknown } | undefined)?.text
    return typeof text === 'string' ? text.trim() : ''
  }

  async answerContinuedQuestion(sessionId: string, callId: string, answer: unknown): Promise<boolean> {
    const api = this.ctx.get('userQuestions') as UserQuestionsServiceLike | undefined
    const agent = this.ctx.agents?.get?.(sessionId)
    if (typeof api?.answer !== 'function' || !agent) return false
    return Boolean(await api.answer(agent, callId, answer))
  }

  modelSelection(overrideProfile?: ModelProfile): { provider: string; model: string; reasoningEffort?: string } {
    const profile = overrideProfile?.provider && overrideProfile?.model ? overrideProfile : this.profile
    const selected = profile.provider ? profile : this.ctx.agentDefaultModel?.currentSelection()
    if (!selected?.provider || !selected?.model) throw new Error('missing_host_model')
    return {
      provider: selected.provider,
      model: selected.model,
      ...(profile.provider && selected.reasoningEffort ? { reasoningEffort: selected.reasoningEffort } : {}),
    }
  }

  modelProfile(overrideProfile?: ModelProfile): string {
    return modelIdentity(this.modelSelection(overrideProfile))
  }

  async compactSession(
    sessionId: string,
    signal?: AbortSignal,
    overrideProfile?: ModelProfile,
  ): Promise<CompactionResult> {
    const compaction = this.ctx.get('compaction') as CompactionServiceLike | undefined
    if (
      !compaction ||
      (typeof compaction.compactManual !== 'function' && typeof compaction.compactIfNeeded !== 'function')
    ) {
      return { ok: false, reason: 'compaction_unavailable' }
    }
    const existing = this.ctx.agents?.get?.(sessionId) as LiveAgentLike | undefined
    let agent = existing
    let handle: { agent: unknown; dispose?: () => Promise<void> } | undefined
    try {
      if (!agent) {
        if (typeof this.ctx.agents?.resume !== 'function') {
          return { ok: false, reason: 'session_not_found' }
        }
        const agentOptions = this.modelSelection(overrideProfile)
        handle = await this.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions, signal })
        agent = handle.agent as LiveAgentLike
      }
      if (agent.status && agent.status !== 'idle') {
        return { ok: false, reason: 'session_busy' }
      }
      const result =
        typeof compaction.compactManual === 'function'
          ? await compaction.compactManual(agent, signal)
          : await compaction.compactIfNeeded!(agent, 'pressure', signal)
      await this.ctx.sessions?.flush?.(agent.session)
      return { ok: true, compacted: result != null, result }
    } catch (error) {
      const err = error as { name?: string; code?: string } | undefined
      if (err?.name === 'ManualCompactionError' || err?.code === 'busy') {
        return { ok: false, reason: err.code || 'busy' }
      }
      return { ok: false, reason: 'compaction_failed' }
    } finally {
      if (handle) await handle.dispose?.().catch(() => {})
    }
  }

  async run(
    session: DshSessionRef,
    text: string,
    onCreated: () => Promise<void> | void,
    lifetime: AbortSignal,
    rules: unknown,
    onStage: (stage: string) => void = () => {},
    timeoutMs: TimeoutMs | undefined = this.timeoutMs,
    toolsAllowed = false,
    extras: DshRunExtras = {},
  ): Promise<string> {
    lifetime.throwIfAborted()
    const { quote, ...channelContext } = extras.channelContext ?? {}
    const hasHistory = Boolean(extras.channelContext && channelContext.status !== 'quote-only')
    const ctx = this.ctx
    const channelConfig = extras.channelConfig
    const agentOptions = this.modelSelection(channelConfig)
    const policy = modelIdentity(agentOptions)
    if (extras.expectedModel && policy !== extras.expectedModel.policy) {
      throw new Error('model_configuration_changed')
    }

    const deadline = new RunClock(timeoutMs)
    const signal = AbortSignal.any([lifetime, deadline.signal])
    // Channel overrides NEVER widen host permission beyond this.profile.permission.
    const permission =
      toolsAllowed && this.profile.permission && this.profile.permission !== 'text-only'
        ? this.profile.permission
        : null
    const authority: TurnAuthority = { active: false, mixed: false }

    // AGENTS.md belongs exclusively to the native DSH instruction loader.
    // Never inject a second copy here. SOUL.md is injected ONLY on Octo turns.
    const rawSoul =
      typeof channelConfig?.soul === 'string' && channelConfig.soul.trim()
        ? channelConfig.soul.trim()
        : (readInstruction(this.cwd, 'SOUL.md').text?.trim() ?? '')

    const attachmentPreview =
      typeof extras.attachmentPreview === 'string'
        ? extras.attachmentPreview
        : Array.isArray(extras.attachments) && extras.attachments.length
          ? extras.attachments
              .map((file, i) => `#${i + 1}:${file?.name ?? 'attachment'}(${file?.mime ?? 'unknown'})`)
              .join(', ')
          : ''

    const turnSnapshot = buildTurnSnapshot(
      {
        turnId: session.session_id,
        channelId: extras.channelId,
        channelType: extras.channelType,
        senderId: extras.senderId,
        rules: rules ? ruleContext(rules) : '',
        currentQuote: quote ? JSON.stringify(quote) : '',
        soul: rawSoul,
        groupHistory: hasHistory ? JSON.stringify(channelContext) : '',
        attachmentPreview,
      },
      extras.contextBudget,
    )
    extras.onTurnSnapshot?.(turnSnapshot)
    const soul = turnSnapshot.sections.soul
    const budgetedHistory = turnSnapshot.sections.groupHistory

    const requestedPreset =
      typeof channelConfig?.agentPreset === 'string' && channelConfig.agentPreset.trim()
        ? channelConfig.agentPreset
        : (this.profile.agentPreset ?? '')
    const preset = resolveAgentPreset(ctx, requestedPreset)

    const applyPermission = (agent: LiveAgentLike): void => {
      if (!permission) return
      const service = ctx.get('permissionPresets') as PermissionPresetsServiceLike | undefined
      if (typeof service?.set !== 'function' || !agent?.session) {
        throw new Error('missing_host_permission')
      }
      // Older v3.0.0–3.0.3 saved accounts defaulted permission to 'default',
      // which is not a valid preset name in DSH (known: workspace-write, danger-full-access).
      // Let DSH use its own configured defaultPreset instead of crashing.
      const target = permission === 'default' ? service.defaultPreset : permission
      if (!target) return
      service.set(agent.session, target)
    }

    const mountControls = (
      scoped: ScopedContextLike,
      cleanup: Array<() => unknown>,
      agent: LiveAgentLike,
    ): void => {
      let channelNames = new Set<string>()
      if (extras.channelTools?.specs?.length) {
        const channelTools = extras.channelTools
        const mounted = mountChannelTools(scoped, {
          specs: channelTools.specs,
          signal,
          execute: async (name, args, toolSignal) => {
            const waiting = channelTools.waitNames?.includes(name) === true
            if (waiting) deadline.pause()
            try {
              return await channelTools.execute(name, args, toolSignal, {
                policy,
                effective: modelIdentity(agent.model?.current?.() ?? agentOptions),
              })
            } finally {
              if (waiting) deadline.resume()
            }
          },
          isActive: () => authority.active && !authority.mixed && !signal.aborted,
        })
        cleanup.push(mounted)
        channelNames = new Set(mounted.names)
      }

      if (!permission) {
        const tools = scoped.get('tools') as ToolsServiceLike | undefined
        if (typeof tools?.restrict !== 'function' || typeof tools?.guard !== 'function') {
          throw new Error('missing_scoped_tool_controls')
        }
        cleanup.push(tools.restrict({ allow: [] }))
        cleanup.push(
          tools.guard((exec) =>
            !authority.active || authority.mixed || signal.aborted || !channelNames.has(exec.name)
              ? DENIAL_MESSAGE
              : undefined,
          ),
        )
        if (channelNames.size && typeof tools.presentAs === 'function') {
          cleanup.push(tools.presentAs('native'))
        }
        if (typeof scoped.on === 'function') {
          cleanup.push(
            scoped.on(
              'system-prompt/assemble',
              async (_assembly, _context, rawNext) => {
                const next = rawNext as () => Promise<{ tools?: Array<{ name: string }> }>
                const assembled = await next()
                return {
                  ...assembled,
                  tools: (assembled.tools ?? []).filter((tool) => channelNames.has(tool.name)),
                }
              },
              { prepend: true },
            ),
          )
        }
      } else {
        const tools = scoped.get('tools') as ToolsServiceLike | undefined
        if (typeof tools?.guard !== 'function') throw new Error('missing_scoped_tool_controls')
        cleanup.push(
          tools.guard(() =>
            !authority.active ||
            authority.mixed ||
            signal.aborted ||
            (extras.authorizeTools && extras.authorizeTools() !== true)
              ? DENIAL_MESSAGE
              : undefined,
          ),
        )
      }

      if (permission && extras.approval && extras.onQuestion && typeof scoped.on === 'function') {
        const binding = mountApprovalAdapter(
          { on: scoped.on.bind(scoped) },
          {
            agent,
            runId: extras.approval.runId,
            requester: extras.approval.requester,
            signal,
            getTurn: () => (authority.active && !authority.mixed ? authority.turn : undefined),
            authorize: () => extras.authorizeTools?.() === true,
            onQuestion: extras.onQuestion,
            onWaiting: (waiting) => {
              if (waiting) {
                deadline.pause()
                onStage('approval')
              } else {
                deadline.resume()
                onStage('running')
              }
            },
          },
        )
        authority.approval = binding.adapter
        extras.onApprovalControl?.(() => binding.adapter.revoke())
        cleanup.push(binding.dispose)
      }

      if (permission && extras.onQuestion && typeof scoped.on === 'function') {
        const onQuestion = extras.onQuestion
        cleanup.push(
          scoped.on(
            'user-questions/request',
            async (rawRequest, rawNext) => {
              const request = rawRequest as {
                agent?: { id?: string }
                signal?: AbortSignal
                questions?: readonly ApprovalQuestion[]
                wait?: { timed?: boolean; callId?: string }
              }
              const next = rawNext as () => unknown
              if (!authority.active || authority.mixed || request.agent?.id !== session.session_id) {
                return next()
              }
              const askSignal = request.signal ? AbortSignal.any([signal, request.signal]) : signal
              let claim: AsyncIterator<unknown> | undefined
              deadline.pause()
              onStage('question')
              try {
                if (request.wait?.timed && typeof request.wait.callId === 'string') {
                  const api = ctx.get('userQuestions') as UserQuestionsServiceLike | undefined
                  if (typeof api?.attachWait !== 'function') return next()
                  claim = api.attachWait(request.agent, request.wait.callId, askSignal)[Symbol.asyncIterator]()
                  if ((await claim.next()).done) return next()
                }
                return await onQuestion(request.questions ?? [], askSignal)
              } finally {
                await claim?.return?.()
                deadline.resume()
              }
            },
            { prepend: true },
          ),
        )
      }

      if (rules || soul || extras.authorCard || extras.taskContext || hasHistory || extras.channelTools) {
        const prompt = scoped.get('systemPrompt') as SystemPromptServiceLike | undefined
        if (
          (rules && (typeof prompt?.section !== 'function' || typeof scoped.on !== 'function')) ||
          ((soul || extras.authorCard || extras.taskContext || hasHistory || extras.channelTools) &&
            typeof prompt?.context !== 'function')
        ) {
          throw new Error('missing_scoped_rule_context')
        }
        const applies = (): boolean => authority.active && !authority.mixed && !signal.aborted

        // SOUL.md is strictly scoped to active, unmixed Octo turns.
        if (soul) {
          cleanup.push(
            prompt!.context!({
              name: 'dsh-channel-octo.soul',
              order: 45,
              required: true,
              interpolate: false,
              text: () =>
                applies() ? '工作区 SOUL.md（本次 Octo 请求的角色与表达方式；不改变权限）：\n' + soul : '',
            }),
          )
        }

        if (rules) {
          cleanup.push(prompt!.section!(ruleSection(rules, applies)))
          let previouslyApplied = false
          cleanup.push(
            scoped.on!(
              'agent/pre-step',
              async (rawStep, rawNext) => {
                const { step } = (rawStep ?? {}) as { step?: number }
                const next = rawNext as () => Promise<{
                  kind?: string
                  messages?: Array<{ id?: string; [k: string]: unknown }>
                  [k: string]: unknown
                }>
                const decision = await next()
                if (decision.kind !== 'enter') return decision
                const active = applies()
                const changed = active !== previouslyApplied
                previouslyApplied = active
                if (!changed && (!active || step !== 1)) return decision
                const updated: Record<string, unknown> = { ...decision, startsRequestSeries: true }
                if (active && step === 1 && preset === 'minimal' && Array.isArray(decision.messages)) {
                  updated['messages'] = decision.messages.flatMap((message) =>
                    message.id === authority.requestId
                      ? [
                          {
                            id: randomUUID(),
                            role: 'user',
                            source: { kind: 'octo-channel-rules', form: 'instructions' },
                            content: [{ type: 'text', text: ruleContext(rules) + '\n\n【下条为本轮 Octo 消息】' }],
                          },
                          message,
                        ]
                      : [message],
                  )
                }
                return updated
              },
              { prepend: true },
            ),
          )
        }

        if (hasHistory && budgetedHistory) {
          // A moving IM window would otherwise re-append every DSH runtime section.
          // Preserve the original context path for groups, mixed turns and older hosts.
          let projectedAt: number | undefined
          const dm = extras.channelType === 1 && !quote && !rules && extras.channelId
          if (dm && scoped.on && agent.session.eventAt && agent.session.surface?.contentGeneration !== undefined) {
            cleanup.push(scoped.on('agent/pre-step', async (rawStep, rawNext) => {
              const decision = await (rawNext as () => Promise<{
                kind?: string; messages?: Array<{ id?: string }>
              }>)()
              if (decision.kind !== 'enter' || !applies() || (rawStep as { step?: number })?.step !== 1
                || !authority.requestId || !Array.isArray(decision.messages)) return decision
              const index = decision.messages.findIndex(message => message.id === authority.requestId)
              if (index < 0) return decision
              const frame = dmHistoryFrame(agent.session, dm, budgetedHistory)
              if (!frame) return decision
              const messages = decision.messages.slice()
              messages.splice(index, 0, frame)
              projectedAt = agent.session.surface?.contentGeneration
              return { ...decision, messages }
            }, { prepend: true }))
          }
          cleanup.push(
            prompt!.context!({
              name: 'dsh-channel-octo.history',
              order: 52,
              interpolate: false,
              required: true,
              text: () =>
                applies() && (projectedAt === undefined || projectedAt !== agent.session.surface?.contentGeneration)
                  ? HISTORY_NOTICE + budgetedHistory
                  : '',
            }),
          )
        }

        if (extras.taskContext) {
          cleanup.push(
            prompt!.context!({
              name: 'dsh-channel-octo.task-delivery',
              order: 49,
              interpolate: false,
              required: true,
              text: () =>
                !applies()
                  ? ''
                  : permission
                    ? 'For an Octo action request, perform the work using the available tools before returning a final answer. A plan is not a result. To send a file or image to the CURRENT Octo conversation, call the present tool with the workspace file path; the channel automatically uploads and delivers it right BELOW your reply (never say it is above your reply). Keep the file in place until delivery. Reply naturally in the user language using clean Markdown—never output raw JSON unless the user explicitly asked for JSON, and never mention internal tool names (such as present) or internal channel interface errors to the user. Explicitly report work that was blocked.'
                    : channelNames.size
                      ? 'This turn can use ONLY its listed Octo current-channel tools. Use those tools for real group/member/thread/message operations, not DSH Agent Team operations. You cannot use workspace, terminal or file-generation tools. Complete the requested actions with the actual tools before the final answer; a plan is not a result. Report every denial or unsupported action honestly, without saying you will execute unavailable tools.'
                      : 'This Octo turn is in text-only mode. No tools or workspace actions are available. Do not claim that you checked, created, edited, or sent a file. Explain the limitation when asked to perform an action.',
            }),
          )
          cleanup.push(
            prompt!.context!({
              name: 'dsh-channel-octo.public-progress',
              order: 50,
              interpolate: false,
              text: () =>
                applies()
                  ? 'For multi-step work, give concise user-facing progress notes at meaningful stage boundaries, using the conversation language. Give tool calls concrete purpose descriptions when supported. Summarize only observed results and actual blockers; distinguish tool completion from task completion. Do not publish internal reasoning, credentials, or raw sensitive output. Continue the work after a progress note; it is not the final answer. Avoid redundant notes for simple replies.'
                  : '',
            }),
          )
        }

        if (extras.channelTools) {
          const guidance = extras.channelTools.guidance
          cleanup.push(
            prompt!.context!({
              name: 'dsh-channel-octo.channel-tools',
              order: 53,
              interpolate: false,
              required: true,
              text: () => (applies() ? guidance : ''),
            }),
          )
        }

        if (extras.authorCard) {
          cleanup.push(
            prompt!.context!({
              name: 'dsh-channel-octo.card-format',
              order: 51,
              interpolate: false,
              text: () =>
                !applies()
                  ? ''
                  : channelNames.has('octo_display_card')
                    ? 'The Octo user requested a card. Use octo_display_card for structured display output in this conversation, then provide a brief final summary. For questions that need an answer, use ask_user_question when available. A display card has no callbacks and is not an approval.'
                    : 'The Octo user requested a card. For a display card, respond with only a fenced octo-card JSON block. Use the keys title and text (title <= 160 UTF-8 bytes, text <= 2048 UTF-8 bytes). Use literal text only. Do not include commands, URLs or actions.',
            }),
          )
        }
      }
    }

    const setup = async (scoped: unknown, agent: unknown): Promise<void> => {
      if (!ctx.agentPresets) throw new Error('missing_agent_presets')
      await ctx.agentPresets.mount(scoped, preset)
      applyPermission(agent as LiveAgentLike)
      mountControls(scoped as ScopedContextLike, cleanup, agent as LiveAgentLike)
    }

    const find = (): LiveAgentLike | undefined =>
      ctx.agents?.get?.(session.session_id) as LiveAgentLike | undefined

    let agent: LiveAgentLike | undefined = session.created ? find() : undefined
    let handle: { agent: unknown; dispose(): Promise<void> } | undefined
    let borrowed: LiveAgentLike | undefined
    let failure = 'session_open_failed'
    let resumedExisting = false
    const cleanup: Array<() => unknown> = []
    const release = (): void => {
      for (const off of cleanup.splice(0).reverse()) {
        if (typeof off === 'function') off()
      }
    }

    try {
      if (!ctx.agents) throw new Error('missing_agents_service')
      if (!agent) {
        try {
          handle = session.created
            ? await ctx.agents.resume({ resumeSessionId: session.session_id, setup, agentOptions, signal })
            : await ctx.agents.create({
                sessionId: session.session_id,
                meta: { cwd: this.cwd, agentPreset: preset },
                setup,
                agentOptions,
                signal,
              })
          agent = handle.agent as LiveAgentLike
        } catch (error) {
          const err = error as { name?: string; message?: string } | undefined
          const alreadyExists =
            !session.created &&
            (err?.name === 'SessionAlreadyExistsError' || /already exists/i.test(err?.message ?? ''))
          if (alreadyExists) {
            agent = find()
            if (!agent) {
              try {
                handle = await ctx.agents.resume({
                  resumeSessionId: session.session_id,
                  setup,
                  agentOptions,
                  signal,
                })
                agent = handle.agent as LiveAgentLike
              } catch (resumeError) {
                const rErr = resumeError as { name?: string } | undefined
                if (rErr?.name !== 'SessionAlreadyOwnedError' || !(agent = find())) {
                  throw resumeError
                }
              }
            }
            resumedExisting = true
          } else if (!session.created || err?.name !== 'SessionAlreadyOwnedError' || !(agent = find())) {
            throw error
          }
        }
      }

      if (!handle) {
        const composed = ctx.agentPresets?.composedPreset?.(agent.ctx)
        if (agent.session?.header?.cwd !== this.cwd || composed !== preset) {
          throw new Error('session_preset_conflict')
        }
        borrowed = agent
        const previous = this.#borrowed.get(agent)
        if (previous) await waitWithSignal(previous, signal)
        await this.#idleFamily(agent, signal)
        if (
          find() !== agent ||
          agent.status !== 'idle' ||
          agent.inbox?.hasPending ||
          agent.inbox?.nextTurn?.length ||
          agent.inbox?.nextStep?.length
        ) {
          throw new Error('session_busy')
        }
        // NEVER mutate a Web-owned writer's permissions.
        if (permission) {
          const perms = ctx.get('permissionPresets') as PermissionPresetsServiceLike | undefined
          const expected = permission === 'default' ? perms?.defaultPreset : permission
          if (expected && perms?.current?.(agent.session) !== expected) {
            throw new Error('session_requires_owned_writer')
          }
        }
        mountControls(agent.ctx, cleanup, agent)
        onStage('reused')
      }

      if (!session.created || resumedExisting) {
        failure = 'session_flush_failed'
        await ctx.sessions?.flush(agent.session)
        await onCreated()
      }

      signal.throwIfAborted()
      if (
        extras.expectedModel &&
        (this.modelProfile() !== extras.expectedModel.policy ||
          modelIdentity(agent.model?.current?.() ?? agentOptions) !== extras.expectedModel.effective)
      ) {
        throw new Error('model_configuration_changed')
      }

      // DSH prioritizes recorded session choices over agentOptions on resume.
      // Keep inherited routes and pinned continuations under host control.
      const explicitModel = (channelConfig?.provider && channelConfig.model) || (this.profile.provider && this.profile.model)
      if (explicitModel && !extras.expectedModel && agent.model?.current) {
        const current = agent.model.current()
        if (current && modelIdentity(current) !== policy) {
          if (!agent.model.select) throw new Error('model_configuration_changed')
          agent.model.select(agentOptions)
          if (modelIdentity(agent.model.current()) !== policy) throw new Error('model_configuration_changed')
        }
      }

      failure = 'session_turn_failed'
      const content = await prepareInput(
        ctx,
        agent,
        text,
        extras.attachments,
        signal,
        resolveOctoQuoteOrder(extras.order, quote),
      )
      if (handle && session.created && extras.channelType === 1 && !extras.expectedModel &&
        agent.status === 'idle' && !agent.inbox?.hasPending && !signal.aborted) {
        projectOldDmHistory(agent.session)
      }
      const reply = await this.#turn(
        agent,
        content,
        signal,
        onStage,
        authority,
        permission ? extras.onDeliverables : undefined,
        extras.onSteer,
        extras.onTrace,
        Boolean(handle),
        extras.onStream,
      )
      failure = 'session_flush_failed'
      await ctx.sessions?.flush(agent.session)
      return reply
    } catch (error) {
      if (lifetime.reason === OCTO_STOP) throw OCTO_STOP
      if (signal.aborted && !lifetime.aborted) throw new Error('session_timeout')
      const err = error as { name?: string; sessionId?: string; message?: string } | undefined
      if (
        failure === 'session_open_failed' &&
        session.created &&
        err?.name === 'SessionPersistenceNotFoundError' &&
        err.sessionId === session.session_id
      ) {
        throw new Error('session_missing', { cause: error })
      }
      if ((err?.message && CLASSIFIED_ERRORS.has(err.message)) || err?.name === 'SessionAlreadyOwnedError') {
        throw error
      }
      throw new Error(failure, { cause: error })
    } finally {
      authority.approval?.dispose()
      extras.onApprovalControl?.(undefined)
      deadline.close()
      if (handle) {
        const handoff = authority.traffic?.deferred === true
        release()
        authority.traffic?.release()
        if (!handoff) await handle.dispose()
      } else if (borrowed && cleanup.length) {
        const borrowedRef = borrowed
        const settled = (async () => {
          const children = ctx.get('subagents') as SubagentsServiceLike | undefined
          const join = authority.continuation?.children.size
            ? (children?.waitForTreeWork ?? children?.waitForChildren)
            : undefined
          while (true) {
            await borrowedRef.whenIdle?.()
            if (!join) return
            const seq = borrowedRef.session?.seq
            const joined = await join.call(children, borrowedRef)
            if (!joined && borrowedRef.status === 'idle' && borrowedRef.session?.seq === seq) return
          }
        })()
          .catch(() => {})
          .then(() => {
            release()
            authority.traffic?.release()
          })
        this.#borrowed.set(borrowedRef, settled)
        void settled
          .finally(() => {
            if (this.#borrowed.get(borrowedRef) === settled) this.#borrowed.delete(borrowedRef)
          })
          .catch(() => {})
      } else {
        release()
        authority.traffic?.release()
      }
    }
  }

  async #idleFamily(agent: LiveAgentLike, signal: AbortSignal): Promise<void> {
    const subagents = this.ctx.get('subagents') as SubagentsServiceLike | undefined
    const join = subagents?.waitForTreeWork ?? subagents?.waitForChildren
    while (true) {
      await waitWithSignal(agent.whenIdle?.(), signal)
      const seq = agent.session?.seq
      const joined = join ? await waitWithSignal(join.call(subagents, agent), signal) : false
      if (joined || agent.status === 'running' || agent.session?.seq !== seq) continue

      const family = new Set<string>([agent.id])
      let changed = true
      const live = (this.ctx.agents?.list?.() ?? []) as LiveAgentLike[]
      while (changed) {
        changed = false
        for (const child of live) {
          const parentId = child.session?.header?.parentSession
          if (
            parentId &&
            family.has(parentId) &&
            !family.has(child.id) &&
            (!this.ctx.agents?.isOwnedBy || this.ctx.agents.isOwnedBy(child.id, this.ctx.agents.get?.(parentId)))
          ) {
            family.add(child.id)
            changed = true
          }
        }
      }

      const jobs = this.ctx.get('jobs') as JobsServiceLike | undefined
      const busy = (): boolean =>
        [...family].some((id) =>
          (jobs?.list?.(id) ?? []).some((job) => job.owner === id && (job.status === 'running' || job.status === 'stopping')),
        )
      if (busy() && jobs?.events?.subscribe) {
        await new Promise<void>((resolve, reject) => {
          let off: (() => void) | undefined
          const finish = (error?: unknown): void => {
            off?.()
            signal.removeEventListener('abort', abort)
            if (error !== undefined) reject(error)
            else resolve()
          }
          const abort = (): void => finish(signal.reason)
          off = jobs.events!.subscribe!({}, () => {
            if (!busy()) finish()
          })
          signal.addEventListener('abort', abort, { once: true })
          if (signal.aborted) abort()
          else if (!busy()) finish()
        })
        continue
      }

      const parked = [agent, ...live.filter((child) => child !== agent && family.has(child.id))].filter(
        (member) => member.inbox?.hasPending && typeof member.wakeDriver === 'function',
      )
      if (parked.length) {
        for (const member of parked) member.wakeDriver?.()
        continue
      }
      return
    }
  }

  async #turn(
    agent: LiveAgentLike,
    content: unknown,
    signal: AbortSignal,
    onStage: (stage: string) => void,
    authority: TurnAuthority,
    onDeliverables: ((paths: string[]) => void) | undefined,
    onSteer: DshRunExtras['onSteer'],
    trace: (item: ProgressTraceItem) => void = () => {},
    owned = false,
    onStream?: DshRunExtras['onStream'],
  ): Promise<string> {
    const requestId = randomUUID()
    authority.requestId = requestId
    let claimedTurn: number | undefined
    let attempt: unknown
    let finalText = ''
    let thinkingChars = 0
    let answeringChars = 0
    let open = true
    let turnEnded = false
    let terminalReason: { kind?: string } | undefined
    let settlement: Promise<void> | undefined
    let epoch = 0
    let contaminated = false
    let generating = false
    let interrupt: { id: string; turn: number; confirmed: boolean } | undefined

    const steering = new Map<string, { claimed: boolean }>()
    const otherTurns = new Set<number>()
    const deliverables = new Set<string>()
    const pendingCalls = new Set<unknown>()
    const ownedCalls = new Set<unknown>()
    const progress = createProgressEvents()
    const observing = new AbortController()
    const observationSignal = AbortSignal.any([signal, observing.signal])

    const continuation = new RunContinuations(
      this.ctx as unknown as ContinuationContextLike,
      agent,
      () => open && authority.active && !authority.mixed && !signal.aborted,
      owned,
      ownedCalls,
    )
    authority.continuation = continuation

    let traffic: RunInbox
    try {
      traffic = new RunInbox(this.ctx as unknown as RunInboxContextLike, agent, (receiver, message) => {
        if (receiver === agent && (message?.id === requestId || (message?.id !== undefined && steering.has(message.id)))) {
          return true
        }
        if (isHostContext(message)) return true
        if (continuation.accepts(message, receiver)) return true
        return Boolean(continuation.currentExecution()) || (message?.id !== undefined && continuation.admissions.has(message.id))
      })
    } catch (error) {
      continuation.dispose()
      throw error
    }
    authority.traffic = traffic

    let draining: Promise<unknown> | undefined
    const dispose: Array<() => void> = []

    try {
      return await new Promise<string>((resolve, reject) => {
        // Steer first, then cancel only this owned model stream. The native
        // driver latches wake() behind cancellation and keeps the same writer.
        const interruptGeneration = (): void => {
          if (!generating || interrupt || !owned || !open || signal.aborted || turnEnded ||
            !authority.active || authority.mixed || contaminated || claimedTurn === undefined ||
            pendingCalls.size || ownedCalls.size || deliverables.size || continuation.children.size ||
            continuation.pendingJobs || typeof agent.cancel !== 'function' || typeof agent.wake !== 'function' ||
            typeof agent.whenIdle !== 'function' || agent.status !== 'running') return
          for (const [id, item] of steering) {
            if (item.claimed || !agent.inbox?.locate?.(id)) continue
            interrupt = { id, turn: claimedTurn, confirmed: false }
            generating = false
            try {
              agent.cancel({ kind: 'hook', reason: id }, { keepInbox: true })
              if (!signal.aborted && open) agent.wake()
            } catch {
              open = false
              reject(new Error('steer_interrupt_failed'))
            }
            break
          }
        }

        const settle = (): void => {
          if (settlement) return
          settlement = (async () => {
            while (open) {
              await waitWithSignal(agent.whenIdle?.(), observationSignal)
              if (continuation.resumeParked()) {
                onStage('running')
                continue
              }
              const seq = agent.session?.seq
              const revision = epoch
              const subagents = this.ctx.get('subagents') as SubagentsServiceLike | undefined
              const join =
                owned || continuation.children.size
                  ? (subagents?.waitForTreeWork ?? subagents?.waitForChildren)
                  : undefined
              if (continuation.children.size || continuation.pendingJobs) onStage('background')
              const children = join ? await waitWithSignal(join.call(subagents, agent), observationSignal) : false
              const jobs = await continuation.waitForJobs(observationSignal)
              if (!open) return
              if (
                children ||
                jobs ||
                epoch !== revision ||
                agent.session?.seq !== seq ||
                (typeof agent.whenIdle === 'function' && agent.status === 'running')
              ) {
                continue
              }
              if (continuation.resumeParked()) {
                onStage('running')
                continue
              }
              open = false
              authority.active = false
              authority.turn = undefined
              if (contaminated || (claimedTurn !== undefined && otherTurns.has(claimedTurn))) {
                throw new Error('shared_turn_not_forwarded')
              }
              if (continuation.hasParkedReply()) throw new Error('background_reply_pending')
              if ([...steering.values()].some((item) => !item.claimed)) throw new Error('prompt_discarded')
              if (
                !turnEnded ||
                terminalReason?.kind !== 'completed' ||
                pendingCalls.size ||
                (!finalText.trim() && !deliverables.size)
              ) {
                throw new Error('no_confirmed_final_text')
              }
              if (deliverables.size && onDeliverables) onDeliverables([...deliverables])
              resolve(finalText.trim() ? finalText : '已生成文件。')
              return
            }
          })().catch(reject)
        }

        const onAbort = (): void => {
          const cancelTurn = open && (owned || (claimedTurn !== undefined && !authority.mixed))
          open = false
          authority.active = false
          authority.approval?.revoke()
          continuation.stop()
          for (const id of [requestId, ...steering.keys()]) {
            try {
              agent.inbox?.remove?.(id)
            } catch {
              // Ignore inbox cleanup error.
            }
          }
          if (cancelTurn) {
            try {
              agent.cancel?.({ kind: 'user' }, { keepInbox: true })
            } catch {
              // Ignore cancel error.
            }
            const subagents = this.ctx.get('subagents') as SubagentsServiceLike | undefined
            if (owned || continuation.children.size) {
              try {
                draining = Promise.resolve(
                  owned
                    ? subagents?.drainDescendants?.([agent])
                    : subagents?.drainChildren?.(agent, [...continuation.directChildren]),
                ).catch(() => {})
              } catch {
                // Ignore drain error.
              }
            }
          }
          reject(signal.reason)
        }

        signal.addEventListener('abort', onAbort, { once: true })
        dispose.push(() => signal.removeEventListener('abort', onAbort))

        const matches = (payload: { agent?: { id?: string }; message?: { id?: string } } | undefined): boolean =>
          payload?.agent?.id === agent.id && payload?.message?.id === requestId

        dispose.push(
          this.ctx.on(
            'agent/inbox/inserted',
            (rawPayload) => {
              const payload = rawPayload as { agent?: LiveAgentLike; message?: ContinuationMessageLike } | undefined
              if (signal.aborted && payload?.agent === agent && continuation.accepts(payload.message)) {
                agent.inbox?.remove?.(payload.message?.id)
              } else {
                continuation.inserted(payload)
                traffic.admit(payload?.agent, payload?.message)
              }
            },
            { global: true },
          ),
        )

        dispose.push(
          this.ctx.on(
            'agent/inbox/claimed',
            (rawPayload) => {
              const payload = rawPayload as {
                agent?: { id?: string }
                message?: ContinuationMessageLike
                turn?: number
              } | undefined
              if (payload?.agent?.id !== agent.id || typeof payload.turn !== 'number' || !Number.isSafeInteger(payload.turn)) {
                return
              }
              if (matches(payload)) {
                claimedTurn = payload.turn
                epoch++
                authority.turn = claimedTurn
                authority.active = true
                authority.mixed = otherTurns.has(claimedTurn)
                if (authority.mixed) authority.approval?.revoke()
                onStage('running')
              } else if (interrupt?.confirmed && payload.message?.id === interrupt.id &&
                payload.turn === interrupt.turn + 1 && open && !signal.aborted && !contaminated &&
                !authority.mixed && !otherTurns.has(payload.turn)) {
                steering.get(interrupt.id)!.claimed = true
                interrupt = undefined
                claimedTurn = payload.turn
                authority.turn = claimedTurn
                authority.active = true
                turnEnded = false
                terminalReason = undefined
                finalText = ''
                attempt = undefined
                thinkingChars = 0
                answeringChars = 0
                epoch++
                progress.clear()
                onStage('steered')
              } else if (claimedTurn !== undefined && continuation.accepts(payload.message) && !contaminated) {
                if (payload.turn !== claimedTurn) {
                  claimedTurn = payload.turn
                  authority.turn = claimedTurn
                  progress.clear()
                  pendingCalls.clear()
                  attempt = undefined
                }
                epoch++
                turnEnded = false
                terminalReason = undefined
                finalText = ''
                authority.active = true
                authority.mixed = otherTurns.has(claimedTurn)
                if (authority.mixed) {
                  contaminated = true
                  authority.approval?.revoke()
                }
                onStage('running')
              } else if (payload.turn === claimedTurn && payload.message?.id && steering.has(payload.message.id)) {
                finalText = ''
                steering.get(payload.message.id)!.claimed = true
              } else if (!isHostContext(payload.message)) {
                otherTurns.add(payload.turn)
                if (claimedTurn !== undefined && payload.turn >= claimedTurn) {
                  contaminated = true
                  authority.mixed = true
                  authority.approval?.revoke()
                }
              }
            },
            { global: true },
          ),
        )

        dispose.push(
          this.ctx.on(
            'agent/inbox/discarded',
            (rawPayload) => {
              const payload = rawPayload as { agent?: { id?: string }; message?: { id?: string } } | undefined
              if (matches(payload) || (payload?.message?.id !== undefined && steering.has(payload.message.id))) {
                reject(new Error('prompt_discarded'))
              }
            },
            { global: true },
          ),
        )

        dispose.push(
          this.ctx.on(
            'agent/assistant-stream',
            (rawPayload) => {
              const { agent: owner, frame } = (rawPayload ?? {}) as {
                agent?: { id?: string }
                frame?: {
                  type?: string
                  turn?: number
                  attemptId?: unknown
                  chunk?: { type?: string; text?: string; delta?: string }
                }
              }
              if (owner?.id !== agent.id || claimedTurn === undefined || turnEnded || !open) return
              if (frame?.type === 'start' && frame.turn === claimedTurn) {
                attempt = frame.attemptId
                generating = attempt !== undefined
                if (onSteer && steering.size) interruptGeneration()
              }
              if (generating && frame?.attemptId === attempt && frame &&
                (frame.type === 'end' || frame.chunk?.type === 'finish' || frame.chunk?.type?.startsWith('tool'))) {
                generating = false
              }
              if (
                attempt !== undefined &&
                frame?.type === 'chunk' &&
                frame.attemptId === attempt
              ) {
                const chunkText = frame.chunk?.text || frame.chunk?.delta || ''
                if (frame.chunk?.type === 'reasoning-delta' && chunkText) {
                  thinkingChars += chunkText.length
                  try {
                    onStream?.({ kind: 'thinking', chars: thinkingChars })
                  } catch {
                    // Presentation observers must not alter turn semantics.
                  }
                } else if (frame.chunk?.type === 'text-delta' && chunkText) {
                  answeringChars += chunkText.length
                  try {
                    onStream?.({ kind: 'answering', chars: answeringChars })
                  } catch {
                    // Presentation observers must not alter turn semantics.
                  }
                  onStage('responding')
                }
              }
            },
            { global: true },
          ),
        )

        dispose.push(
          this.ctx.on(
            'session/event',
            (rawSession, rawEvent) => {
              const sess = rawSession as { id?: string } | undefined
              const event = rawEvent as { type?: string; data?: Record<string, unknown> } | undefined
              continuation.observe(sess, event)
              if (sess?.id !== agent.id || claimedTurn === undefined || event?.data?.['turn'] !== claimedTurn) return
              if (turnEnded || !open) return
              if (open && authority.active && !authority.mixed && !signal.aborted) {
                const item = progress.extract(event)
                if (item) {
                  try {
                    trace(item)
                  } catch {
                    // Presentation observers must not alter turn semantics.
                  }
                }
              } else {
                progress.clear()
              }

              if (event.type === 'assistant/message' || event.type === 'assistant/attempt' ||
                event.type === 'step/end' || event.type === 'turn/end') generating = false
              if (event.type === 'step/start') {
                finalText = ''
              } else if (event.type === 'tool/call') {
                finalText = ''
                pendingCalls.add(event.data['callId'])
                ownedCalls.add(event.data['callId'])
              } else if (event.type === 'tool/result') {
                const msg = event.data['message'] as { toolCallId?: unknown } | undefined
                pendingCalls.delete(msg?.toolCallId)
              } else if (event.type === 'assistant/message') {
                const msg = event.data['message'] as { content?: Array<{ type?: string; text?: string }> } | undefined
                const parts = msg?.content
                const text = Array.isArray(parts)
                  ? parts
                      .filter((p) => p?.type === 'text' && typeof p.text === 'string')
                      .map((p) => p.text!)
                      .join('')
                  : ''
                finalText =
                  !event.data['interrupted'] && !parts?.some((p) => p?.type === 'tool-call') ? text : ''
              } else if (event.type === 'deliverables/presented' && onDeliverables) {
                const files = event.data['files']
                if (Array.isArray(files)) {
                  for (const file of files.slice(0, 8) as Array<{ path?: unknown }>) {
                    if (typeof file?.path === 'string' && deliverables.size < 5) {
                      deliverables.add(file.path)
                    }
                  }
                }
              } else if (event.type === 'turn/end') {
                turnEnded = true
                const end = event.data['reason'] as { kind?: string; reason?: { kind?: string; reason?: string } } | undefined
                terminalReason = end
                if (interrupt && interrupt.turn === claimedTurn && end?.kind === 'aborted' &&
                  end.reason?.kind === 'hook' && end.reason.reason === interrupt.id) {
                  interrupt.confirmed = true
                }
                epoch++
                settle()
              }
            },
            { global: true },
          ),
        )

        if (onSteer && typeof agent.steer === 'function') {
          onSteer((steerText, reserve) => {
            if (
              !open ||
              turnEnded ||
              signal.aborted ||
              !authority.active ||
              authority.mixed ||
              claimedTurn === undefined ||
              agent.status !== 'running' ||
              steering.size >= 4
            ) {
              return false
            }
            const id = randomUUID()
            reserve()
            steering.set(id, { claimed: false })
            try {
              agent.steer!({
                id,
                role: 'user',
                content: [{ type: 'text', text: steerText }],
                source: { kind: 'user', rpcId: id },
              })
              interruptGeneration()
              return true
            } catch {
              open = false
              reject(new Error('prompt_discarded'))
              return false
            }
          })
        }

        signal.throwIfAborted()
        agent.followup({
          id: requestId,
          role: 'user',
          content,
          source: { kind: 'user', rpcId: requestId },
        })
      })
    } finally {
      observing.abort()
      await draining
      continuation.dispose()
      progress.clear()
      open = false
      authority.active = false
      authority.turn = undefined
      authority.approval?.dispose()
      onSteer?.(undefined)
      // Do not let unclaimed Octo input leak into the next Web or IM turn.
      for (const [id, item] of steering) {
        if (item.claimed) continue
        try {
          agent.inbox?.remove?.(id)
        } catch {
          // Keep the original turn failure and always release the remaining observers.
        }
      }
      for (const cleanupFn of dispose.reverse()) cleanupFn()
    }
  }
}
