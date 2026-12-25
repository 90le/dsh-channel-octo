/**
 * Owned subagent & background-job continuation tracking for one Octo request.
 * Never suppresses native completion notifications with job.wait(); kills only
 * jobs owned by this request on stop.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export interface ContinuationMessageLike {
  readonly id?: string
  readonly source?: { readonly kind?: string; readonly senderSessionId?: string }
}

export interface ContinuationAgentLike {
  readonly id: string
  readonly status?: string
  readonly session?: { readonly header?: { readonly parentSession?: string } }
  readonly inbox?: { readonly nextTurn?: readonly ContinuationMessageLike[]; readonly nextStep?: readonly ContinuationMessageLike[] }
  readonly ctx?: {
    on?: (event: string, listener: (...args: unknown[]) => unknown, opts?: Record<string, unknown>) => () => void
  }
  readonly wakeDriver?: () => unknown
  readonly runMaintenance?: (fn: (signal: AbortSignal) => Promise<unknown>) => Promise<unknown>
}

interface JobRecordLike {
  readonly id: string
  readonly owner: string
  readonly status: string
}

interface JobsServiceLike {
  list?: (ownerId: string) => JobRecordLike[]
  kill?: (jobId: string, ownerId: string, reason: string) => unknown
  events?: {
    subscribe?: (filter: Record<string, unknown>, listener: (event: { type: string; job?: JobRecordLike }) => void) => () => void
  }
}

export interface ContinuationContextLike {
  get?: (name: string) => unknown
  agents?: {
    get?: (id: string | undefined) => unknown
    isOwnedBy?: (childId: string, parent: unknown) => boolean
  }
  on?: (event: string, listener: (...args: unknown[]) => unknown, opts?: Record<string, unknown>) => () => void
}

interface ExecutionAdmission {
  readonly sender: ContinuationAgentLike
  readonly name: string
  readonly callId: unknown
  readonly rootCallId: unknown
  readonly token: unknown
  open: boolean
}

export class RunContinuations {
  readonly children = new Set<string>()
  readonly directChildren = new Set<string>()
  readonly admissions = new Map<string, Record<string, unknown>>()
  readonly owned: boolean

  #ctx: ContinuationContextLike
  #agent: ContinuationAgentLike
  #active: () => boolean
  #calls: Set<unknown>
  #jobs = new Map<string, boolean>()
  #jobOwners = new Map<string, string>()
  #foreignJobOwners = new Set<string>()
  #foreignJobs: boolean
  #waiters = new Set<() => void>()
  #reawakened = new Set<string>()
  #execution = new AsyncLocalStorage<ExecutionAdmission | undefined>()
  #toolOff: (() => void) | undefined
  #childOff: (() => void) | undefined
  #jobsOff: (() => void) | undefined
  #statusOff: (() => void) | undefined

  constructor(
    ctx: ContinuationContextLike,
    agent: ContinuationAgentLike,
    active: () => boolean,
    owned: boolean,
    calls: Set<unknown>,
  ) {
    this.#ctx = ctx
    this.#agent = agent
    this.#active = active
    this.owned = owned
    this.#calls = calls

    this.#toolOff = ctx.on?.(
      'tools/execute',
      (rawExec, rawNext) => {
        const exec = rawExec as {
          agent?: ContinuationAgentLike
          name?: string
          callId?: unknown
          rootCallId?: unknown
          token?: unknown
        }
        const next = rawNext as () => unknown
        const sender = exec?.agent
        const rootCall =
          sender === agent && (calls.has(exec.callId) || calls.has(exec.rootCallId))
        const childCall =
          sender !== undefined &&
          this.children.has(sender.id) &&
          ctx.agents?.get?.(sender.id) === sender
        const admission: ExecutionAdmission | undefined =
          sender && active() && (rootCall || childCall)
            ? {
                sender,
                name: exec.name ?? '',
                callId: exec.callId,
                rootCallId: exec.rootCallId,
                token: exec.token,
                open: true,
              }
            : undefined
        return this.#execution.run(admission, async () => {
          try {
            return await next()
          } finally {
            if (admission) admission.open = false
          }
        })
      },
      { global: true },
    )

    const jobs = ctx.get?.('jobs') as JobsServiceLike | undefined
    this.#foreignJobs = (jobs?.list?.(agent.id) ?? []).some(
      (job) => job.owner === agent.id && (job.status === 'running' || job.status === 'stopping'),
    )

    this.#childOff = agent.ctx?.on?.('subagent/start', (rawInfo) => {
      const info = rawInfo as { id?: string } | undefined
      if (this.currentExecution() && typeof info?.id === 'string') {
        this.children.add(info.id)
        this.directChildren.add(info.id)
      }
    })

    this.#jobsOff = jobs?.events?.subscribe?.({}, (event) => {
      const owner = event.job?.owner
      const jobId = event.job?.id
      if (!owner || !jobId || (owner !== agent.id && !this.children.has(owner))) return
      if (event.type === 'registered' && !this.#jobs.has(jobId)) {
        if (this.currentExecution()?.sender.id === owner) {
          this.#jobs.set(jobId, true)
          this.#jobOwners.set(jobId, owner)
        } else {
          this.#foreignJobOwners.add(owner)
          if (owner === agent.id) this.#foreignJobs = true
        }
      }
      if (this.#jobs.has(jobId) && (event.type === 'settled' || event.type === 'removed')) {
        this.#jobs.set(jobId, false)
        queueMicrotask(() => {
          for (const done of [...this.#waiters]) done()
        })
      }
    })

    this.#statusOff = ctx.on?.(
      'agent/status',
      (rawPayload) => {
        const { agent: child, status } = (rawPayload ?? {}) as {
          agent?: ContinuationAgentLike
          status?: string
        }
        if (
          !active() ||
          status !== 'idle' ||
          !child ||
          !this.children.has(child.id) ||
          !this.pendingFor(child.id) ||
          typeof child.runMaintenance !== 'function'
        ) {
          return
        }
        try {
          void child.runMaintenance((signal) => this.waitForJobs(signal, child.id)).catch(() => {})
        } catch {
          // Ignore maintenance hook errors on dying child scopes.
        }
      },
      { global: true },
    )
  }

  observe(session: { id?: string } | undefined, event: { type?: string; data?: Record<string, unknown> } | undefined): void {
    if (!this.#active() || !session?.id || !event?.type) return
    const data = event.data
    if (
      this.currentExecution() &&
      (session.id === this.#agent.id || this.children.has(session.id)) &&
      event.type === 'subagent/catalog' &&
      typeof data?.['childId'] === 'string'
    ) {
      this.children.add(data['childId'])
      if (session.id === this.#agent.id) this.directChildren.add(data['childId'])
    }
    if (
      (session.id === this.#agent.id || this.children.has(session.id)) &&
      event.type === 'job/registered' &&
      data?.['owner'] === session.id &&
      typeof data['jobId'] === 'string'
    ) {
      const call = data['toolCall'] as { callId?: unknown; rootCallId?: unknown } | undefined
      if (
        this.#calls.has(call?.callId) ||
        this.#calls.has(call?.rootCallId) ||
        this.currentExecution()?.sender.id === session.id
      ) {
        this.#jobs.set(data['jobId'], true)
        this.#jobOwners.set(data['jobId'], session.id)
      }
    }
  }

  currentExecution(): ExecutionAdmission | undefined {
    const execution = this.#execution.getStore()
    return this.#active() && execution?.open ? execution : undefined
  }

  inserted(payload: { agent?: ContinuationAgentLike; message?: ContinuationMessageLike } = {}): void {
    const { agent, message } = payload
    const source = message?.source
    const admission = this.currentExecution()
    if (
      admission?.name !== 'send_message' ||
      source?.kind !== 'agent-message' ||
      source.senderSessionId !== admission.sender.id ||
      typeof message?.id !== 'string' ||
      !message.id ||
      !agent ||
      typeof agent.id !== 'string' ||
      agent === this.#agent ||
      this.#ctx.agents?.get?.(agent.id) !== agent
    ) {
      return
    }
    const parent = agent.session?.header?.parentSession
    if (parent !== this.#agent.id && !this.children.has(parent ?? '')) return
    if (this.#ctx.agents?.isOwnedBy && !this.#ctx.agents.isOwnedBy(agent.id, this.#ctx.agents.get?.(parent))) {
      return
    }
    this.admissions.set(message.id, {
      sender: admission.sender.id,
      receiver: agent.id,
      callId: admission.callId,
      rootCallId: admission.rootCallId,
      token: admission.token,
    })
    this.children.add(agent.id)
    if (parent === this.#agent.id) this.directChildren.add(agent.id)
  }

  accepts(message: ContinuationMessageLike | undefined, receiver: ContinuationAgentLike = this.#agent): boolean {
    const source = message?.source
    if (source?.kind === 'tool-jobs') {
      if (this.#foreignJobOwners.has(receiver.id)) return false
      if (receiver === this.#agent && this.#foreignJobs) return false
      return [...this.#jobs.keys()].some((id) => (this.#jobOwners.get(id) ?? this.#agent.id) === receiver.id)
    }
    return (
      (source?.kind === 'agent-message' || source?.kind === 'subagent-settled') &&
      typeof source.senderSessionId === 'string' &&
      this.children.has(source.senderSessionId)
    )
  }

  get pendingJobs(): boolean {
    return [...this.#jobs.values()].some(Boolean)
  }

  pendingFor(owner: string): boolean {
    for (const [id, running] of this.#jobs) {
      if (running && (this.#jobOwners.get(id) ?? this.#agent.id) === owner) return true
    }
    return false
  }

  waitForJobs(signal: AbortSignal, owner?: string): Promise<boolean> {
    const isPending = (): boolean => (owner ? this.pendingFor(owner) : this.pendingJobs)
    if (!isPending()) return Promise.resolve(false)
    return new Promise<boolean>((resolve, reject) => {
      const finish = (): void => {
        this.#waiters.delete(check)
        signal.removeEventListener('abort', abort)
      }
      const check = (): void => {
        if (!isPending()) {
          finish()
          resolve(true)
        }
      }
      const abort = (): void => {
        finish()
        reject(signal.reason)
      }
      this.#waiters.add(check)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      else check()
    })
  }

  hasParkedReply(): boolean {
    if (this.#agent.status !== 'idle') return false
    const pending = [...(this.#agent.inbox?.nextTurn ?? []), ...(this.#agent.inbox?.nextStep ?? [])]
    return pending.some((message) => this.accepts(message))
  }

  resumeParked(): boolean {
    if (!this.#active()) return false
    let resumed = false
    const candidates: ContinuationAgentLike[] = [this.#agent]
    for (const id of this.children) {
      const child = this.#ctx.agents?.get?.(id) as ContinuationAgentLike | undefined
      if (child) candidates.push(child)
    }
    for (const receiver of candidates) {
      if (receiver.status !== 'idle' || typeof receiver.wakeDriver !== 'function') continue
      const messages = [...(receiver.inbox?.nextTurn ?? []), ...(receiver.inbox?.nextStep ?? [])].filter(
        (message) => this.accepts(message, receiver),
      )
      if (!messages.length) continue
      if (messages.every((m) => this.#reawakened.has(`${receiver.id}\0${m.id ?? ''}`))) continue
      for (const m of messages) {
        this.#reawakened.add(`${receiver.id}\0${m.id ?? ''}`)
      }
      receiver.wakeDriver()
      resumed = true
    }
    return resumed
  }

  stop(): void {
    const registry = this.#ctx.get?.('jobs') as JobsServiceLike | undefined
    for (const [id, active] of this.#jobs) {
      if (!active) continue
      try {
        registry?.kill?.(id, this.#jobOwners.get(id) ?? this.#agent.id, 'Octo task stopped')
      } catch {
        // Best-effort cancellation of owned jobs.
      }
    }
  }

  dispose(): void {
    this.#jobsOff?.()
    this.#childOff?.()
    this.#toolOff?.()
    this.#statusOff?.()
    this.#execution.disable()
    this.admissions.clear()
    this.#waiters.clear()
    this.#reawakened.clear()
  }
}
