import { setTimeout as delay } from 'node:timers/promises'
import { admit, OctoError } from '../octo.js'
import { receiveRealtime } from '../realtime.js'
import { QuestionBridge } from '../questions.js'
import { DirectoryDiscovery } from '../directory-discovery.js'
import { OCTO_STOP } from '../im-controls.js'
import { jobRoute, routeKey } from './inbound.js'

export const CLOSE_DEADLINE_MS = 4000

export async function awaitWithDeadline(tasks, deadlineMs = CLOSE_DEADLINE_MS) {
  const list = [...tasks].filter(Boolean)
  if (!list.length) return
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(resolve, deadlineMs)
    timer.unref?.()
  })
  try {
    await Promise.race([Promise.allSettled(list), timeout])
  } finally {
    clearTimeout(timer)
  }
}

export const recoveryMethods = {
  async drain(signal) {
    const shutdown = new AbortController()
    const lifetime = AbortSignal.any([signal, shutdown.signal])
    let failed = false, failure
    try {
      while (!lifetime.aborted && !failed) {
        const cap = this.config.maxConcurrentTurns ?? 4
        while (!this.paused && !failed && !lifetime.aborted && this.activeByRoute.size < cap) {
          const job = this.store.next(Date.now(), [...this.activeByRoute.values()].map(active => jobRoute(active.job)))
          if (!job) break
          const key = routeKey(jobRoute(job))
          if (this.activeByRoute.has(key)) throw new Error('octo_lane_already_active')
          const active = { job, key, config: this.config, controller: new AbortController(),
            startedAt: Date.now(), terminalSignal: lifetime, merged: [],
            questions: new QuestionBridge({ api: this.api, store: this.store, log: this.log }) }
          this.activeByRoute.set(key, active)
          this.followups.delete(job.message_id)
          active.work = Promise.resolve().then(async () => {
            try { await this.process(job, AbortSignal.any([lifetime, active.controller.signal]), active) }
            catch (error) {
              if (!(active.controller.signal.reason === OCTO_STOP && error === OCTO_STOP) && !lifetime.aborted && !failed) {
                failed = true
                failure = error
              }
            } finally {
              if (active.controller.signal.reason === OCTO_STOP && !active.deleted && !lifetime.aborted) {
                try {
                  if (active.question && await active.authorizeTerminal?.()) {
                    await active.questions.closeCard(active.question, '任务已停止，旧卡片不能继续提交。', lifetime)
                  }
                  await active.progress?.finish('stopped', { interrupted: true, detail: '收到 /stop，已停止本次任务。' })
                } catch { this.log('stop_feedback_unconfirmed') }
              }
              this.activeByRoute.delete(key)
            }
          })
        }
        if (!failed) await delay(150, undefined, { signal: lifetime })
      }
      if (failed) throw failure
    } finally {
      shutdown.abort()
      await awaitWithDeadline([...this.activeByRoute.values()].map(active => active.work), CLOSE_DEADLINE_MS)
    }
  },

  async run(signal) {
    const identity = await this.api.verify(this.config.botUid, this.config.spaceId, signal)
    this.config.ownerUid = identity?.ownerUid
    this.api.configureChannel?.(this.config)
    this.log('bot_verified')
    await this.questions.closeInterrupted(signal)
    if (this.config.transport === 'websocket') return this.runRealtime(signal)
    const stop = new AbortController()
    const lifetime = AbortSignal.any([signal, stop.signal])
    this.intakeSignal = lifetime
    this.inbox.connection(false)
    this.inbox.connection(true)
    const draining = this.drain(lifetime)
    const receiving = this.poll(lifetime)
    const recovery = this.inbox.run(lifetime)
    try { await Promise.all([receiving, draining, recovery]) }
    finally {
      stop.abort()
      await awaitWithDeadline([receiving, draining, recovery, ...this.stopControls, ...this.appIntakes.values(), ...this.ambientChecks], CLOSE_DEADLINE_MS)
    }
  },

  async poll(signal) {
    let failures = 0
    while (!signal.aborted) {
      try {
        await this.deferredFeedback(signal)
        await this.ingest(signal)
        if (failures || !this.pollReady) this.log('octo_poll_ok')
        this.pollReady = true
        failures = 0
      } catch (error) {
        if (signal.aborted) return
        if (!(error instanceof OctoError) || [401, 403].includes(error.status)) throw error
        failures++
        this.log('octo_poll_' + error.code)
        await delay(Math.max(error.retryAfterMs, Math.min(30_000, 1000 * (2 ** Math.min(5, failures)))), undefined, { signal })
      }
    }
  },

  async pollCardEvents(signal) {
    let failures = 0
    while (!signal.aborted) {
      try {
        await this.deferredFeedback(signal)
        const late = Date.now() >= (this.lateCardPollAt ?? 0) && this.store.hasDeferredCards?.()
        const recover = this.config.botKind !== 'app' && typeof this.api.events === 'function'
          && this.inbox.enabled && typeof this.store.eventRecovery === 'function'
        if (recover) await this.ingest(signal, 'recover')
        else if (this.store.hasOpenCard() || late) {
          this.lateCardPollAt = Date.now() + 30000
          await this.ingest(signal, true)
        } else {
          await this.flushCardAcks(signal)
          await delay(500, undefined, { signal })
        }
        failures = 0
      } catch (error) {
        if (signal.aborted) return
        if (this.config.botKind !== 'app') this.store.eventRecoveryFailed?.(true)
        this.log('card_action_poll_failed')
        await delay(Math.max(error?.retryAfterMs ?? 0, Math.min(30_000, 1000 * 2 ** Math.min(5, ++failures))), undefined, { signal })
      }
    }
  },

  async runRealtime(lifetime) {
    const stop = new AbortController()
    const signal = AbortSignal.any([lifetime, stop.signal])
    this.intakeSignal = signal
    if (this.config.botKind !== 'app' && this.inbox.enabled) this.store.activateEventRecovery?.()
    const discovery = new DirectoryDiscovery({ api: this.api, store: this.store, config: () => this.config,
      online: () => this.inbox.online, paused: () => this.stopIntake, log: this.log }).run(signal)
    const accept = m => {
      signal.throwIfAborted()
      const candidate = admit({ message: {
        message_id: m.messageId, message_seq: m.messageSeq, from_uid: m.fromUid, channel_type: m.channelType,
        channel_id: m.channelId, timestamp: m.timestamp, payload: m.payload,
      } }, this.config)
      if (candidate && !this.stopIntake) this.inbox.receive('ws:' + candidate.messageId, candidate)
    }
    const receiving = receiveRealtime({ api: this.api, botUid: this.config.botUid, accept, signal, log: this.log,
      connection: online => this.inbox.connection(online) })
    const draining = this.drain(signal)
    const cardEvents = this.pollCardEvents(signal)
    const recovery = this.inbox.run(signal)
    try {
      await Promise.all([receiving, draining, cardEvents, recovery, discovery])
    } finally {
      stop.abort()
      await awaitWithDeadline([receiving, draining, cardEvents, recovery, discovery, ...this.stopControls, ...this.appIntakes.values(), ...this.ambientChecks], CLOSE_DEADLINE_MS)
    }
  },
}
