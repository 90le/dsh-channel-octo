/**
 * Strict Web vs Octo turn isolation for a DSH session driver.
 * Keeps other producers' messages in the durable inbox without letting the
 * active Octo turn claim or steer with them. Restores the native inbox on
 * release and wakes parked Web messages unchanged.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export interface InboxMessageLike {
  readonly id?: string
  readonly source?: { readonly kind?: string; readonly senderSessionId?: string }
}

export interface AgentInboxLike {
  nextStep: InboxMessageLike[]
  nextTurn: InboxMessageLike[]
  hasPending: boolean
  mutate?: (target: string, index: number, deleteCount: number, items: InboxMessageLike[], notify?: boolean) => void
  locate?: (id: string | undefined) => { target: string; index: number } | undefined
  remove?: (id: string | undefined) => void
  claim?: (target: string, turn: number) => InboxMessageLike[]
}

export interface IsolatedAgentLike {
  id: string
  status?: string
  inbox?: AgentInboxLike
  dispatch?: { emit: (event: string, payload: unknown) => void }
  session?: { header?: { parentSession?: string; cwd?: string } }
  wakeDriver?: (...args: unknown[]) => unknown
  send?: (message: InboxMessageLike, ...args: unknown[]) => unknown
  kick?: (...args: unknown[]) => unknown
}

export interface RunInboxContextLike {
  agents?: {
    get?: (id: string | undefined) => unknown
    list?: () => unknown[]
    isOwnedBy?: (childId: string, parent: unknown) => boolean
  }
  on?: (event: string, listener: (payload: { agent?: IsolatedAgentLike }) => void, opts?: Record<string, unknown>) => () => void
}

interface AttachedEntry {
  readonly inbox: AgentInboxLike
  readonly proxy: AgentInboxLike
  readonly wake: (...args: unknown[]) => unknown
  readonly guardedWake: (...args: unknown[]) => unknown
  readonly send: ((message: InboxMessageLike, ...args: unknown[]) => unknown) | undefined
  readonly guardedSend: (message: InboxMessageLike, ...args: unknown[]) => unknown
  readonly kick: (...args: unknown[]) => unknown
  readonly guardedKick: (...args: unknown[]) => unknown
}

export class RunInbox {
  #ctx: RunInboxContextLike
  #root: IsolatedAgentLike
  #accepts: (receiver: IsolatedAgentLike, message: InboxMessageLike) => boolean
  #entries = new Map<IsolatedAgentLike, AttachedEntry>()
  #allowed = new Map<string, string>()
  #seen = new Map<string, string>()
  #released = false
  #execution = new AsyncLocalStorage<IsolatedAgentLike>()
  #off: (() => void) | undefined

  constructor(
    ctx: RunInboxContextLike,
    root: IsolatedAgentLike,
    accepts: (receiver: IsolatedAgentLike, message: InboxMessageLike) => boolean,
  ) {
    this.#ctx = ctx
    this.#root = root
    this.#accepts = accepts
    try {
      this.attach(root)
      for (const candidate of (ctx.agents?.list?.() ?? []) as IsolatedAgentLike[]) {
        if (this.belongs(candidate)) this.attach(candidate)
      }
      this.#off = ctx.on?.(
        'agent/created',
        ({ agent }) => {
          if (agent && this.belongs(agent)) this.attach(agent)
        },
        { global: true },
      )
    } catch (error) {
      this.release(false)
      throw error
    }
  }

  belongs(agent: IsolatedAgentLike | undefined): boolean {
    const visited = new Set<string>()
    let current = agent
    while (current && !visited.has(current.id)) {
      if (current === this.#root) return true
      visited.add(current.id)
      const parentId = current.session?.header?.parentSession
      const parent = this.#ctx.agents?.get?.(parentId) as IsolatedAgentLike | undefined
      if (this.#ctx.agents?.isOwnedBy && (!parent || !this.#ctx.agents.isOwnedBy(current.id, parent))) {
        return false
      }
      current = parent
    }
    return false
  }

  admit(agent: IsolatedAgentLike | undefined, message: InboxMessageLike | undefined): void {
    if (!agent || !message || !this.#entries.has(agent)) return
    const key = `${agent.id}\0${message.id ?? ''}`
    const version = JSON.stringify(message)
    if (!this.#seen.has(key) && this.#accepts(agent, message)) {
      this.#allowed.set(key, version)
    }
    this.#seen.set(key, version)
  }

  admitted(agent: IsolatedAgentLike, message: InboxMessageLike): boolean {
    return this.#allowed.get(`${agent.id}\0${message.id ?? ''}`) === JSON.stringify(message)
  }

  attach(agent: IsolatedAgentLike): void {
    if (this.#entries.has(agent)) return
    const inbox = agent.inbox
    const wake = agent.wakeDriver
    const send = agent.send
    const kick = agent.kick
    if (
      !inbox ||
      typeof inbox.mutate !== 'function' ||
      typeof agent.dispatch?.emit !== 'function' ||
      typeof wake !== 'function' ||
      typeof kick !== 'function'
    ) {
      return
    }
    if (agent !== this.#root && inbox.hasPending) throw new Error('session_busy')

    const self = this
    const isAllowed = (message: InboxMessageLike): boolean => self.admitted(agent, message)
    const pending = (target: 'nextStep' | 'nextTurn'): InboxMessageLike[] => inbox[target].filter(isAllowed)

    const proxy = new Proxy(inbox, {
      get(target, prop) {
        if (prop === 'nextStep' || prop === 'nextTurn') {
          return self.#execution.getStore() === agent ? pending(prop) : inbox[prop]
        }
        if (prop === 'hasPending') {
          return self.#execution.getStore() === agent
            ? pending('nextStep').length > 0 || pending('nextTurn').length > 0
            : inbox.hasPending
        }
        if (prop === 'claim') {
          return (claimTarget: string, turn: number): InboxMessageLike[] => {
            const chosen = [
              ...pending('nextStep'),
              ...(claimTarget === 'next-turn' ? pending('nextTurn').slice(0, 1) : []),
            ]
            for (const message of chosen) {
              const location = inbox.locate?.(message.id)
              if (location && inbox.mutate) {
                inbox.mutate(location.target, location.index, 1, [], false)
              }
            }
            for (const message of chosen) {
              agent.dispatch?.emit('agent/inbox/claimed', { message, turn })
            }
            return chosen
          }
        }
        const value = Reflect.get(target, prop, target) as unknown
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
      },
    })

    const execution = this.#execution
    const guardedKick = function (this: unknown, ...args: unknown[]): unknown {
      return execution.run(agent, () => kick.apply(this, args))
    }
    const guardedWake = function (this: unknown, ...args: unknown[]): unknown {
      if (pending('nextStep').length || pending('nextTurn').length) {
        return wake.apply(this, args)
      }
      return undefined
    }
    const guardedSend = function (this: unknown, message: InboxMessageLike, ...args: unknown[]): unknown {
      if (agent !== self.#root && !self.#accepts(agent, message)) {
        throw new Error('此子智能体正在执行 Octo 任务。请在主对话发送消息，或等待子任务结束后重试。')
      }
      return send?.call(this, message, ...args)
    }

    this.#entries.set(agent, {
      inbox,
      proxy,
      wake,
      guardedWake,
      send,
      guardedSend,
      kick,
      guardedKick,
    })
    agent.inbox = proxy
    agent.wakeDriver = guardedWake
    agent.kick = guardedKick
    if (typeof send === 'function') agent.send = guardedSend
  }

  get deferred(): boolean {
    for (const [agent, { inbox }] of this.#entries) {
      if ([...inbox.nextStep, ...inbox.nextTurn].some((msg) => !this.admitted(agent, msg))) {
        return true
      }
    }
    return false
  }

  release(wake = true): void {
    if (this.#released) return
    this.#released = true
    this.#off?.()

    // Restore every member before waking any member so children can deliver
    // synchronous startup notifications to their restored parent.
    for (const [agent, entry] of this.#entries) {
      if (agent.inbox === entry.proxy) agent.inbox = entry.inbox
      if (agent.wakeDriver === entry.guardedWake) agent.wakeDriver = entry.wake
      if (agent.send === entry.guardedSend) agent.send = entry.send
      if (agent.kick === entry.guardedKick) agent.kick = entry.kick
    }
    for (const [agent, { inbox }] of this.#entries) {
      if (wake && inbox.hasPending && this.#ctx.agents?.get?.(agent.id) === agent) {
        agent.wakeDriver?.()
      }
    }
    this.#execution.disable()
    this.#entries.clear()
    this.#allowed.clear()
    this.#seen.clear()
  }
}
