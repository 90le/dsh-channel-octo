/**
 * Explicit typed Finite-State Machine for Octo account lifecycle.
 */
import type { AccountStatus } from '../../contracts/index.ts'

export type AccountEvent =
  | 'enable'
  | 'disable'
  | 'credentials_missing'
  | 'credentials_restored'
  | 'connected'
  | 'disconnected'
  | 'retry'
  | 'fatal_error'
  | 'stop'
  | 'stopped'
  | 'restart'

export type AccountTransitionTable = Readonly<
  Record<AccountStatus, Readonly<Partial<Record<AccountEvent, AccountStatus>>>>
>

export const ACCOUNT_STATES: readonly AccountStatus[] = Object.freeze([
  'disabled',
  'starting',
  'online',
  'reconnecting',
  'stopping',
  'waiting_credentials',
  'faulted',
])

export const ACCOUNT_TRANSITIONS: AccountTransitionTable = Object.freeze({
  disabled: Object.freeze({
    enable: 'starting',
    credentials_missing: 'waiting_credentials',
  }),
  starting: Object.freeze({
    connected: 'online',
    disconnected: 'reconnecting',
    credentials_missing: 'waiting_credentials',
    fatal_error: 'faulted',
    stop: 'stopping',
    disable: 'stopping',
  }),
  online: Object.freeze({
    disconnected: 'reconnecting',
    credentials_missing: 'waiting_credentials',
    fatal_error: 'faulted',
    stop: 'stopping',
    disable: 'stopping',
    restart: 'reconnecting',
  }),
  reconnecting: Object.freeze({
    connected: 'online',
    credentials_missing: 'waiting_credentials',
    fatal_error: 'faulted',
    stop: 'stopping',
    disable: 'stopping',
    retry: 'starting',
  }),
  stopping: Object.freeze({
    stopped: 'disabled',
    fatal_error: 'faulted',
  }),
  waiting_credentials: Object.freeze({
    credentials_restored: 'starting',
    disable: 'disabled',
    stop: 'disabled',
    fatal_error: 'faulted',
  }),
  faulted: Object.freeze({
    retry: 'starting',
    enable: 'starting',
    credentials_missing: 'waiting_credentials',
    disable: 'disabled',
    stop: 'disabled',
  }),
})

export function canTransitionAccount(from: AccountStatus, event: AccountEvent): boolean {
  return ACCOUNT_TRANSITIONS[from]?.[event] !== undefined
}

export function transitionAccount(from: AccountStatus, event: AccountEvent): AccountStatus {
  const next = ACCOUNT_TRANSITIONS[from]?.[event]
  if (!next) {
    const error = new Error(`invalid_account_transition:${from}->${event}`)
    ;(error as Error & { code: string }).code = 'invalid_account_transition'
    throw error
  }
  return next
}

export interface AccountTransitionEntry {
  readonly from: AccountStatus
  readonly event: AccountEvent
  readonly to: AccountStatus
  readonly at: number
}

export class AccountFSM {
  #state: AccountStatus
  #history: AccountTransitionEntry[] = []
  readonly #maxHistory: number

  constructor(initial: AccountStatus = 'disabled', maxHistory = 32) {
    this.#state = initial
    this.#maxHistory = Math.max(1, maxHistory)
  }

  get state(): AccountStatus {
    return this.#state
  }

  get history(): readonly AccountTransitionEntry[] {
    return this.#history
  }

  can(event: AccountEvent): boolean {
    return canTransitionAccount(this.#state, event)
  }

  send(event: AccountEvent, at = Date.now()): AccountStatus {
    const from = this.#state
    const to = transitionAccount(from, event)
    this.#state = to
    this.#history.push({ from, event, to, at })
    if (this.#history.length > this.#maxHistory) {
      this.#history.shift()
    }
    return to
  }

  trySend(
    event: AccountEvent,
    at = Date.now(),
  ): { readonly ok: true; readonly from: AccountStatus; readonly to: AccountStatus } | { readonly ok: false; readonly from: AccountStatus; readonly event: AccountEvent } {
    if (!this.can(event)) return { ok: false, from: this.#state, event }
    const from = this.#state
    const to = this.send(event, at)
    return { ok: true, from, to }
  }

  isRunning(): boolean {
    return this.#state === 'starting' || this.#state === 'online' || this.#state === 'reconnecting'
  }
}
