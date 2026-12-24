import { isAbsolute, relative } from 'node:path'
import { createHash } from 'node:crypto'
import { channelSequence, decimalId, OctoError, permitsRoute } from '../octo.js'
import { prepareAttachment, uploadAttachment } from '../octo-media.js'
import { readDeliverable } from '../dsh-media.js'
import { sendCard } from '../octo-cards.js'
import { finalMentions, textSegments, hasMarkdown } from '../outbound-text.js'
import { apiErrorCode } from '../api-errors.js'
import { OCTO_STOP } from '../im-controls.js'
import { mediaOrigins } from '../config.js'
import { authorizedTools, safeCommand } from './commands.js'

// Persist no credentials. Bind prepared output to the context that produced it;
// presentation/queue settings such as label and sendMode are deliberately absent.
export const deliveryProfile = (config, job) => createHash('sha256').update(JSON.stringify([
  1, config.apiBase, config.botUid, config.spaceId, config.cwd, config.sessionProfile,
  config.ownerUid, config.toolPermission, config.toolScope, authorizedTools(config, job),
  job.channel_type === 5 ? config.threadRuleMode : null,
])).digest('hex')

export const deliveryMediaProfile = config => {
  const { download, upload } = mediaOrigins(config)
  return createHash('sha256').update(JSON.stringify([
    1, [...new Set(download ?? [])].sort(), [...new Set(upload ?? [])].sort(),
    config.mediaMaxBytes ?? 16 * 1024 * 1024,
  ])).digest('hex')
}

export const blockedFileOrigins = new Map([
  ['media_upload_origin_blocked', 'Octo 返回的附件上传域名未获允许，请检查附件上传域名配置。'],
  ['media_download_origin_blocked', 'Octo 返回的附件下载域名未获允许，请检查附件下载域名配置。'],
])

export const deliveryMethods = {
  async deliveryAccess(job, profile, signal, { files = false, command = false, tool = false, mediaProfile } = {}) {
    const current = this.config
    const allowed = () => {
      const live = this.config
      return !this.stopIntake && deliveryProfile(live, job) === profile
        && permitsRoute(live, job.sender, job.channel_type, job.channel_id ?? job.sender)
        && (!job.ambient || live.mentionPolicy === 'octo')
        && (!files || live.allowFiles && live.toolPermission !== 'text-only' && authorizedTools(live, job))
        && (!files || deliveryMediaProfile(live) === mediaProfile)
        && (!command || safeCommand(live, job))
        && (!tool || live.toolPermission !== 'text-only')
    }
    signal.throwIfAborted()
    if (!allowed()) throw new Error('delivery_access_changed')
    try {
      if ((job.directoryRecovery || job.deferredForm || current.botKind === 'app' || job.ambient || current.senderPolicy === 'octo' || job.channel_type !== 1 && current.channelPolicy === 'joined')
        && !await this.api.allowsMessage(job.deferredForm ? { ...current, senderPolicy: 'octo' } : current, job, signal)) throw new Error('delivery_access_changed')
    } catch (error) {
      if (error instanceof OctoError && ['api_authentication_failed', 'api_permission_denied', 'api_not_found', 'api_disabled']
        .includes(apiErrorCode(error))) throw new Error('delivery_access_changed')
      throw error
    }
    signal.throwIfAborted()
    if (!allowed() || this.config.senderPolicy !== current.senderPolicy
      || this.config.channelPolicy !== current.channelPolicy) throw new Error('delivery_access_changed')
    return true
  },

  async deliverReply({ job, meta, merged, config, route, channelType, recipient, signal, progress, authorizeDelivery }) {
    signal.throwIfAborted()
    this.store.sending(job.seq)
    progress?.stage('delivering')
    let confirmed = false
    let members = []
    if (channelType !== 1 && this.api.channel?.members) {
      try { members = await this.api.channel.members(route, signal) }
      catch { signal.throwIfAborted(); this.log('channel_members_unavailable') }
    }
    const replyTo = channelType !== 1 && decimalId(job.message_id) && channelSequence(job.message_seq) && job.input.trim()
      ? { message_id: job.message_id, message_seq: job.message_seq, from_uid: job.sender,
        from_name: members.find(member => member.uid === job.sender)?.name || '群成员',
        payload: { type: 1, content: Array.from(job.input).slice(0, 160).join('') } } : undefined
    const markMedia = (id, count = 1) => {
      confirmed = true
      this.store.recordDelivery(job.seq, id)
      for (let i = 0; i < count; i++) progress?.trace({ kind: 'file-sent' })
    }
    try {
      await authorizeDelivery({ files: !!meta.deliverables?.length, command: !!meta.command || !!meta.cardAction })
      const images = []
      if (meta.deliverables?.length) {
        if (!config.allowFiles || !authorizedTools(config, job) || config.toolPermission === 'text-only') throw new Error('files_not_authorized')
        for (const path of meta.deliverables) {
          await authorizeDelivery({ files: true })
          const file = await readDeliverable(config.cwd, isAbsolute(path) ? relative(config.cwd, path) : path, signal)
          if (typeof this.api.sendPayload !== 'function') {
            markMedia(await uploadAttachment(config, route, file, signal, { authorize: () => authorizeDelivery({ files: true }) }))
            continue
          }
          const payload = await prepareAttachment(config, file, signal, { authorize: () => authorizeDelivery({ files: true }) })
          if (!meta.displayCard && payload.type === 2 && payload.width > 0 && payload.height > 0) images.push(payload)
          else {
            await authorizeDelivery({ files: true })
            markMedia(await this.api.sendPayload(route, payload, signal, replyTo))
          }
        }
      }
      let resultId
      if (meta.displayCard && safeCommand(config, job)) {
        try {
          const result = await sendCard(config, { ...route, operatorUid: job.sender }, meta.displayCard, signal,
            () => !this.stopIntake && safeCommand(this.config, job), () => authorizeDelivery({ command: true, files: !!meta.deliverables?.length }))
          resultId = result.messageId
          confirmed = true
          this.store.recordDelivery(job.seq, resultId)
          if (result.binding) this.store.bindCard(result.binding)
        } catch (error) {
          if (!(error instanceof OctoError) || error.code !== 'card_profile_unavailable') throw error
        }
      }
      if (!resultId) {
        const chunks = textSegments(job.reply)
        if (images.length && chunks.length && !hasMarkdown(job.reply) && !job.reply.includes('@[')) {
          const payload = { type: 14, content: [{ type: 'text', text: chunks[0] },
            ...images.map(({ url, width, height }) => ({ type: 'image', url, width, height }))] }
          if (Buffer.byteLength(JSON.stringify(payload)) <= 48 * 1024) {
            try {
              await authorizeDelivery({ files: true })
              resultId = await this.api.sendPayload(route, payload, signal, replyTo)
              chunks.shift()
              markMedia(resultId, images.length)
              images.length = 0
            } catch (error) {
              if (!(error instanceof OctoError) || !(error.status === 400
                ? apiErrorCode(error) === 'api_invalid_request' : [415, 422].includes(error.status))) throw error
            }
          }
        }
        for (const image of images) {
          await authorizeDelivery({ files: true })
          markMedia(await this.api.sendPayload(route, image, signal, replyTo))
        }
        for (const chunk of chunks) {
          const outbound = finalMentions(chunk, members)
          await authorizeDelivery({ files: !!meta.deliverables?.length, command: !!meta.command || !!meta.cardAction })
          const delivered = await this.api.send(recipient, outbound.text, signal, channelType, replyTo, outbound.mention)
          confirmed = true
          resultId ??= delivered
          if (signal.aborted || chunks.length > 1 || meta.deliverables?.length) this.store.recordDelivery(job.seq, delivered)
        }
      }
      signal.throwIfAborted()
      this.store.sent(job.seq, resultId, merged)
      await progress?.finish('completed')
    } catch (error) {
      if (signal.reason === OCTO_STOP) throw OCTO_STOP
      const blockedOrigin = meta.deliverables?.length && blockedFileOrigins.get(error?.code)
      if (!confirmed && !meta.deliverables?.length && !merged.length && error instanceof OctoError && error.status === 429 && job.attempts < 3) {
        this.store.retry(job.seq, Date.now() + Math.max(error.retryAfterMs, 3000 * (2 ** job.attempts)))
      } else {
        const issue = error?.message === 'delivery_access_changed' ? 'delivery_access_changed'
          : blockedOrigin ? error.code
            : meta.deliverables?.length ? 'file_delivery_not_confirmed' : confirmed ? 'partial_delivery' : 'delivery_not_confirmed'
        this.store.review(job.seq, issue)
        for (const seq of merged) this.store.review(seq, issue)
        this.log(issue)
      }
      await progress?.finish('stopped', error?.message === 'delivery_access_changed'
        ? { detail: '账号设置或频道权限已变更，剩余交付已停止' }
        : meta.deliverables?.length ? { detail: blockedOrigin || '文件或正文尚未确认全部送达' } : undefined)
    }
  },
}
