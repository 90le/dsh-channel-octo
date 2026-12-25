/**
 * Explicit typed Finite-State Machine for durable inbound jobs.
 * Enforces no-ambiguous-replay invariant on review requeues.
 */
import type { JobState } from '../../contracts/index.ts'

export type JobEvent =
  | 'start'
  | 'complete'
  | 'begin_send'
  | 'delivered'
  | 'retry_send'
  | 'stop'
  | 'review'
  | 'ignore'
  | 'requeue'
  | 'recover_interrupted'
  | 'session_missing'

export type JobTransitionTable = Readonly<
  Record<JobState, Readonly<Partial<Record<JobEvent, JobState>>>>
>

export const JOB_STATES: readonly JobState[] = Object.freeze([
  'queued',
  'running',
  'ready',
  'sending',
  'sent',
  'stopped',
  'review',
  'ignored',
])

export const ACTIVE_JOB_STATES: readonly JobState[] = Object.freeze([
  'queued',
  'running',
  'ready',
  'sending',
])

export const TERMINAL_JOB_STATES: readonly JobState[] = Object.freeze([
  'sent',
  'stopped',
  'ignored',
])

export const UNEXECUTED_REVIEW_ISSUES: ReadonlySet<string> = new Set([
  'interrupted_queued',
  'never_started',
  'pre_send_error',
  'queued_timeout',
  'session_open_failed',
])

export const JOB_TRANSITIONS: JobTransitionTable = Object.freeze({
  queued: Object.freeze({
    start: 'running',
    stop: 'stopped',
    review: 'review',
    ignore: 'ignored',
    recover_interrupted: 'review',
  }),
  running: Object.freeze({
    complete: 'ready',
    stop: 'stopped',
    review: 'review',
    ignore: 'ignored',
    recover_interrupted: 'review',
  }),
  ready: Object.freeze({
    begin_send: 'sending',
    stop: 'stopped',
    review: 'review',
    ignore: 'ignored',
    session_missing: 'review',
  }),
  sending: Object.freeze({
    delivered: 'sent',
    retry_send: 'ready',
    stop: 'stopped',
    review: 'review',
    recover_interrupted: 'review',
  }),
  review: Object.freeze({
    requeue: 'queued',
    ignore: 'ignored',
  }),
  sent: Object.freeze({}),
  stopped: Object.freeze({}),
  ignored: Object.freeze({}),
})

export function canTransitionJob(from: JobState, event: JobEvent): boolean {
  return JOB_TRANSITIONS[from]?.[event] !== undefined
}

export function transitionJob(from: JobState, event: JobEvent): JobState {
  const next = JOB_TRANSITIONS[from]?.[event]
  if (!next) {
    const error = new Error(`invalid_job_transition:${from}->${event}`)
    ;(error as Error & { code: string }).code = 'invalid_job_transition'
    throw error
  }
  return next
}

export interface RequeueCandidate {
  readonly state: JobState
  readonly attempts: number
  readonly resultId?: string | null
  readonly issue?: string | null
  readonly input?: string | null
}

/**
 * Manual requeue is strictly allowed ONLY for explicitly unexecuted review jobs:
 * state === 'review', attempts === 0, no resultId, known unexecuted issue, non-empty input.
 */
export function canRequeueJob(candidate: RequeueCandidate): boolean {
  if (candidate.state !== 'review') return false
  if (candidate.attempts !== 0) return false
  if (candidate.resultId !== undefined && candidate.resultId !== null && candidate.resultId !== '') return false
  if (candidate.issue !== undefined && candidate.issue !== null) {
    const baseIssue = candidate.issue.split(':')[0]!.trim()
    if (!UNEXECUTED_REVIEW_ISSUES.has(baseIssue)) {
      return false
    }
  }
  if (candidate.input !== undefined && (typeof candidate.input !== 'string' || candidate.input.length === 0)) {
    return false
  }
  return true
}

export class JobFSM {
  #state: JobState

  constructor(initial: JobState = 'queued') {
    this.#state = initial
  }

  get state(): JobState {
    return this.#state
  }

  can(event: JobEvent): boolean {
    return canTransitionJob(this.#state, event)
  }

  send(event: JobEvent): JobState {
    this.#state = transitionJob(this.#state, event)
    return this.#state
  }

  trySend(
    event: JobEvent,
  ): { readonly ok: true; readonly from: JobState; readonly to: JobState } | { readonly ok: false; readonly from: JobState; readonly event: JobEvent } {
    if (!this.can(event)) return { ok: false, from: this.#state, event }
    const from = this.#state
    const to = this.send(event)
    return { ok: true, from, to }
  }

  isActive(): boolean {
    return ACTIVE_JOB_STATES.includes(this.#state)
  }

  isTerminal(): boolean {
    return TERMINAL_JOB_STATES.includes(this.#state)
  }
}
