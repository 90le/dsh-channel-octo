/**
 * Explicit typed Finite-State Machine for DSH turn ownership & isolation.
 * Guarantees a contaminated or aborted turn can never commit output to Octo.
 */

export type DshTurnState =
  | 'acquiring'
  | 'claimed'
  | 'streaming'
  | 'waiting_user'
  | 'awaiting_subagents'
  | 'committed'
  | 'aborted'
  | 'contaminated'

export type DshTurnEvent =
  | 'claim'
  | 'stream'
  | 'wait_user'
  | 'resume_user'
  | 'await_subagents'
  | 'subagents_done'
  | 'commit'
  | 'abort'
  | 'contaminate'

export type TurnTransitionTable = Readonly<
  Record<DshTurnState, Readonly<Partial<Record<DshTurnEvent, DshTurnState>>>>
>

export const TURN_STATES: readonly DshTurnState[] = Object.freeze([
  'acquiring',
  'claimed',
  'streaming',
  'waiting_user',
  'awaiting_subagents',
  'committed',
  'aborted',
  'contaminated',
])

export const TERMINAL_TURN_STATES: readonly DshTurnState[] = Object.freeze([
  'committed',
  'aborted',
  'contaminated',
])

export const TURN_TRANSITIONS: TurnTransitionTable = Object.freeze({
  acquiring: Object.freeze({
    claim: 'claimed',
    abort: 'aborted',
    contaminate: 'contaminated',
  }),
  claimed: Object.freeze({
    stream: 'streaming',
    wait_user: 'waiting_user',
    await_subagents: 'awaiting_subagents',
    commit: 'committed',
    abort: 'aborted',
    contaminate: 'contaminated',
  }),
  streaming: Object.freeze({
    wait_user: 'waiting_user',
    await_subagents: 'awaiting_subagents',
    commit: 'committed',
    abort: 'aborted',
    contaminate: 'contaminated',
  }),
  waiting_user: Object.freeze({
    resume_user: 'streaming',
    await_subagents: 'awaiting_subagents',
    abort: 'aborted',
    contaminate: 'contaminated',
  }),
  awaiting_subagents: Object.freeze({
    subagents_done: 'streaming',
    wait_user: 'waiting_user',
    commit: 'committed',
    abort: 'aborted',
    contaminate: 'contaminated',
  }),
  committed: Object.freeze({}),
  aborted: Object.freeze({}),
  contaminated: Object.freeze({}),
})

export function canTransitionTurn(from: DshTurnState, event: DshTurnEvent): boolean {
  return TURN_TRANSITIONS[from]?.[event] !== undefined
}

export function transitionTurn(from: DshTurnState, event: DshTurnEvent): DshTurnState {
  const next = TURN_TRANSITIONS[from]?.[event]
  if (!next) {
    const error = new Error(`invalid_turn_transition:${from}->${event}`)
    ;(error as Error & { code: string }).code = 'invalid_turn_transition'
    throw error
  }
  return next
}

export class DshTurnFSM {
  #state: DshTurnState

  constructor(initial: DshTurnState = 'acquiring') {
    this.#state = initial
  }

  get state(): DshTurnState {
    return this.#state
  }

  can(event: DshTurnEvent): boolean {
    return canTransitionTurn(this.#state, event)
  }

  send(event: DshTurnEvent): DshTurnState {
    this.#state = transitionTurn(this.#state, event)
    return this.#state
  }

  trySend(
    event: DshTurnEvent,
  ): { readonly ok: true; readonly from: DshTurnState; readonly to: DshTurnState } | { readonly ok: false; readonly from: DshTurnState; readonly event: DshTurnEvent } {
    if (!this.can(event)) return { ok: false, from: this.#state, event }
    const from = this.#state
    const to = this.send(event)
    return { ok: true, from, to }
  }

  canCommit(): boolean {
    return canTransitionTurn(this.#state, 'commit')
  }

  isTerminal(): boolean {
    return TERMINAL_TURN_STATES.includes(this.#state)
  }

  isContaminated(): boolean {
    return this.#state === 'contaminated'
  }
}
