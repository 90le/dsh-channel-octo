import { permitsRoute } from '../octo.js'
import { Progress } from '../progress.js'
import { QuestionBridge } from '../questions.js'
import { InboxRecovery } from '../inbox.js'
import { AccountTelemetry } from '../telemetry.js'
import { authorizedTools, commandMethods } from './commands.js'
import { deliveryMethods } from './delivery.js'
import { inboundMethods } from './inbound.js'
import { CLOSE_DEADLINE_MS, recoveryMethods } from './recovery.js'
import { executionMethods } from './execution.js'

export { CLOSE_DEADLINE_MS, authorizedTools }

export class Worker {
  constructor({ api, store, host, config, log, attach, isArchived, proposeWebhookChat, telemetry }) {
    Object.assign(this, { api, store, host, config, log, attach, isArchived, proposeWebhookChat })
    this.telemetry = telemetry ?? new AccountTelemetry()
    this.progress = new Progress(api, log, this.telemetry)
    this.questions = new QuestionBridge({ api, store, log })
    this.cursor = '0'
    this.steering = new Set()
    this.activeByRoute = new Map()
    this.followups = new Map()
    this.appIntakes = new Map()
    this.ambientChecks = new Set()
    this.stopControls = new Set()
    this.memberCache = new Map()
    this.inbox = new InboxRecovery({ api, store, log, config: () => this.config,
      questionKey: message => this.questionsFor(message).match(message, { textOnly: true })?.key,
      accept: (id, message, options) => this.acceptInbound(id, message, options) })
  }

  reconfigure(config, host) {
    this.revokeApproval?.()
    this.oboReview?.abort()
    for (const active of this.activeByRoute.values()) {
      active.revokeApproval?.()
      active.oboReview?.abort()
    }
    this.followups.clear()
    this.memberCache?.clear()
    config.ownerUid = this.config.ownerUid
    this.api.configureChannel?.(config)
    this.config = config
    this.host = host
  }

  liveToolAllowed(job, config = this.config) {
    return this.config === config && config.toolPermission !== 'text-only' && authorizedTools(config, job)
      && permitsRoute(config, job.sender, job.channel_type, job.channel_id ?? job.sender)
  }

  async liveToolAccess(job, signal) {
    const config = this.config
    const admission = job.deferredForm ? { ...config, senderPolicy: 'octo' } : config
    if (!this.liveToolAllowed(job, config) || !await this.api.allowsMessage(admission, job, signal)
      || !this.liveToolAllowed(job, config)) throw new Error('octo_access_denied')
    return config
  }

  pause(stopIntake = false) {
    this.paused = true
    this.stopIntake = stopIntake
    const active = [...this.activeByRoute.values()].map(lane => lane.work)
    return active.length ? Promise.allSettled(active) : this.inFlight
  }
}

Object.assign(Worker.prototype, commandMethods, deliveryMethods, inboundMethods, recoveryMethods, executionMethods)
