import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveConfig } from './config.js'
import { detectOctoCli, generateEcoAgentsSnippet, generateEcoSkillSnippet, checkOctoCliUpdate } from './eco-cli.js'
import { redactSecrets } from './review-queue.js'
import { webhookErrors } from './webhook-admin.js'
import { atomicWriteJson, readPrivateJson } from './io-utils.js'

const path = '/api/dsh-channel-octo'
const uiFiles = [
  'ui-kit.js', 'workspace-instructions-view.js', 'assistant-view.js', 'account-editor.js',
  'account-view.js', 'webhook-view.js', 'webhook-chat-view.js', 'doctor-view.js',
  'review-view.js', 'eco-view.js', 'overrides-view.js', 'proactive-view.js', 'ops-view.js',
  'studio-view.js',
]
const rawModules = Object.fromEntries(uiFiles.map(file => [file, readFileSync(new URL('./' + file, import.meta.url), 'utf8')]))
const uiVersion = uiFiles.reduce((hash, file) => hash.update(rawModules[file]), createHash('sha256')).digest('hex').slice(0, 16)
const bust = source => uiFiles.reduce((out, file) => out.replaceAll('./' + file, `./${file}?v=${uiVersion}`), source)
const modules = new Map(uiFiles.map(file => [path + '/' + file, bust(rawModules[file])]))
const moduleEtags = new Map(uiFiles.map(file => [path + '/' + file, `"${uiVersion}-${file}"`]))
const editable = ['senderPolicy', 'channelPolicy', 'mentionPolicy', 'threadRuleMode',
  'allowedUids', 'allowedGroupIds', 'allowedThreadIds', 'progress', 'timeoutMs', 'maxConcurrentTurns',
  'autoTranscribeVoice', 'channelOverrides', 'proactiveRoutes']

function overrides(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !editable.includes(key))) throw new Error('invalid_settings')
  return Object.fromEntries(editable.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]))
}

export function loadSettings(base, stateDir, token, validate = () => {}, admission = {}) {
  const file = join(stateDir, 'web-settings.json')
  const loaded = readPrivateJson(file, 16_384, {})
  if (!loaded.ok) throw new Error('invalid_settings_file')
  let saved = loaded.missing ? {} : overrides(loaded.value)
  // Keep connection and credential destination controlled by the deployment.
  const resolve = changes => {
    const config = resolveConfig({ ...base, ...changes, ...admission }, token === undefined ? process.env
      : { ...process.env, DSH_OCTO_BOT_TOKEN: token })
    validate(config)
    return config
  }
  let config = resolve(saved)
  let revision = randomUUID()
  return {
    get config() { return config },
    revision: () => revision,
    save(input, expected) {
      if (expected !== revision) throw new Error('settings_changed')
      const changes = { ...saved, ...overrides(input) }
      const candidate = resolve(changes)
      if (candidate.transport !== config.transport) throw new Error('transport_managed_by_host')
      atomicWriteJson(file, changes, 0o600)
      config = candidate
      saved = changes
      revision = randomUUID()
    },
  }
}

export function channelView(config) {
  if (!config) return null
  const { botUid, spaceId, apiBase, cwd, transport, senderPolicy, channelPolicy,
    mentionPolicy, threadRuleMode, progress, timeoutMs, maxConcurrentTurns, allowed, groups, threads } = config
  return { botUid, spaceId, ...(config.botKind === 'app' && { botKind: 'app' }), apiBase, cwd, transport, senderPolicy, channelPolicy,
    mentionPolicy, threadRuleMode, progress, timeoutMs, maxConcurrentTurns,
    ...(config.autoTranscribeVoice !== undefined && { autoTranscribeVoice: config.autoTranscribeVoice === true }),
    allowedUids: [...allowed], allowedGroupIds: [...groups], allowedThreadIds: [...threads] }
}

async function body(req, limit = 16_384) {
  let size = 0
  const chunks = []
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    size += part.length
    if (size > limit) { req.resume(); throw new Error('invalid_settings') }
    chunks.push(part)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

const accountErrors = {
  ...webhookErrors,
  accounts_unavailable: 503, credential_provider_unavailable: 503,
  assistant_not_found: 404, assistant_bound: 409, invalid_assistant: 400,
  invalid_instruction: 400, instruction_changed: 409, instruction_unavailable: 500,
  account_not_found: 404, account_changed: 409, account_transition: 409, duplicate_bot: 409,
  invalid_account: 400, invalid_bot_token: 400, bot_identity_mismatch: 400, bot_verification_failed: 400,
  workspace_unavailable: 400, model_unavailable: 400, reasoning_unavailable: 400, permission_unavailable: 400,
  permission_requires_allowlist: 400, settings_changed: 409, channel_not_configured: 409,
  transport_managed_by_host: 400, invalid_settings: 400, invalid_concurrent_turns: 400, settings_not_saved: 500,
  invalid_bot_commands: 400, bot_commands_failed: 502,
  invalid_server: 400,
  app_bot_operation_unavailable: 400,
  review_not_found: 404, invalid_review_action: 400, invalid_review_seq: 400, requeue_refused: 409,
  invalid_config_object: 400, invalid_import_payload: 400,
  invalid_channel_override: 400, invalid_channel_id: 400, channel_override_privilege_escalation: 403,
  invalid_route: 400, invalid_route_label: 400, invalid_channel_type: 400, invalid_quiet_hours: 400,
  invalid_quiet_hours_offset: 400, invalid_rate_limit: 400,
  route_not_registered: 404, route_disabled: 409, quiet_hours_active: 429, rate_limited: 429, permission_denied: 403,
  telemetry_unavailable: 503,
  eco_unavailable: 503, doctor_unavailable: 503, reviews_unavailable: 503, upgrade_check_unavailable: 503,
  unsupported_platform: 400, release_not_found: 502, release_asset_not_found: 502,
  checksum_missing: 502, checksum_mismatch: 502, untrusted_download_origin: 502,
  download_failed: 502, download_too_large: 502, invalid_archive: 502, corrupt_archive: 502,
  unsafe_archive_entry: 502, archive_binary_not_found: 502, invalid_bin_dir: 500,
}

function hostRequestRejection(ctx, gateCtx, req, peer) {
  const connection = (gateCtx ?? ctx).get('connection')
  // DSH 0.2.x exposes connection.requestRejection(req).
  if (typeof connection?.requestRejection === 'function') return connection.requestRejection(req)
  // DSH 0.3.x exposes connection.admit(request), which internally reads
  // connection.authentication on the Cordis context that read `connection`.
  if (typeof connection?.admit === 'function') {
    const protocol = ctx.webServer?.protocol ?? (req.socket?.encrypted ? 'https:' : 'http:')
    const host = typeof req.headers?.host === 'string' && req.headers.host ? req.headers.host : 'localhost'
    let url
    try { url = new URL(req.url ?? '/', `${protocol}//${host}`).href } catch { return 403 }
    let admission
    try {
      admission = connection.admit({
        headers: req.headers ?? {},
        method: req.method ?? 'GET',
        url,
        transport: 'http',
        socket: req.socket,
      })
    } catch {
      // If called on an un-injected Cordis context, fall through to the peer
      // already authorized by dsh-host-webserver instead of returning 500.
      admission = null
    }
    if (admission !== null) {
      if (!admission || typeof admission !== 'object') return 503
      if ('rejection' in admission) return admission.rejection ?? 401
      if (admission.peer?.principal?.kind && admission.peer.principal.kind !== 'owner') return 403
      return undefined
    }
  }
  if (peer && typeof peer === 'object' && peer.principal) {
    if (peer.signal?.aborted) return 401
    return peer.principal.kind === 'owner' ? undefined : 403
  }
  return 503
}

function replyError(send, error, fallback = 'invalid_settings') {
  if (error?.code && ['EACCES', 'EROFS', 'ENOSPC', 'EPERM'].includes(error.code)) {
    return send(500, { error: 'settings_not_saved' })
  }
  const code = Object.hasOwn(accountErrors, error?.message) ? error.message : fallback
  return send(accountErrors[code], { error: code })
}

export function registerWeb(ctx, accounts) {
  let gateCtx
  const gateScope = typeof ctx.inject === 'function'
    ? ctx.inject(['connection', 'connection.authentication'], (loginCtx) => {
        gateCtx = loginCtx
        return () => { if (gateCtx === loginCtx) gateCtx = undefined }
      })
    : undefined
  const disposeRoute = ctx.webServer.register({ kind: 'prefix', path, handler: async (req, res, peer) => {
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(payload))
    }
    try {
      const rejected = hostRequestRejection(ctx, gateCtx, req, peer)
      if (rejected === 503) return send(503, { error: 'auth_unavailable' })
      if (rejected !== undefined) return send(rejected, { error: rejected === 403 ? 'forbidden' : 'authentication_required' })
      const target = new URL(req.url ?? '/', 'http://localhost').pathname
      if (req.method === 'GET' && target === path + '/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        res.write(`event: ready\ndata: ${JSON.stringify({ version: accounts.overviewVersion ?? 1 })}\n\n`)
        const off = accounts.subscribeChanges?.(event => {
          if (!res.writableEnded) res.write(`event: update\ndata: ${JSON.stringify(event)}\n\n`)
        })
        const heartbeat = setInterval(() => {
          if (!res.writableEnded) res.write(': ping\n\n')
        }, 25_000)
        heartbeat.unref?.()
        const cleanup = () => { clearInterval(heartbeat); off?.() }
        req.once?.('close', cleanup)
        res.once?.('close', cleanup)
        return
      }
      if (req.method === 'GET' && target === path) {
        await accounts.reconcileSessions?.()
        accounts.refreshNavigation?.()
        const payload = { ...accounts.overview(), accountUiVersion: uiVersion }
        const etag = `"${uiVersion}-${accounts.overviewVersion ?? 1}"`
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-store' })
          return res.end()
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ETag: etag })
        return res.end(JSON.stringify(payload))
      }
      if (req.method === 'GET' && modules.has(target)) {
        const etag = moduleEtags.get(target)
        if (etag && req.headers['if-none-match'] === etag) {
          res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-store' })
          return res.end()
        }
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...(etag ? { ETag: etag } : {}) })
        return res.end(modules.get(target))
      }
      if (req.method === 'GET' && target === path + '/account-options') return send(200, await accounts.options())
      const assistant = /^\/api\/dsh-channel-octo\/assistants\/(legacy|[a-f0-9-]{36})$/.exec(target)
      const instructions = /^\/api\/dsh-channel-octo\/assistants\/(legacy|[a-f0-9-]{36})\/instructions(?:\/(AGENTS\.md|SOUL\.md))?$/.exec(target)
      const accountInstructions = /^\/api\/dsh-channel-octo\/accounts\/(legacy|[a-f0-9-]{36})\/instructions(?:\/(AGENTS\.md|SOUL\.md))?$/.exec(target)
      const overridesRoute = /^\/api\/dsh-channel-octo\/accounts\/(legacy|[a-f0-9-]{36})\/overrides$/.exec(target)
      const proactiveRoutesRoute = /^\/api\/dsh-channel-octo\/accounts\/(legacy|[a-f0-9-]{36})\/proactive-routes$/.exec(target)
      const trustedEditor = req.headers['x-dsh-octo-client'] === '1' && !['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])
      if (req.method === 'GET') {
        const guardedGets = [
          {
            match: target === path + '/eco/cli-status',
            run: () => accounts.ecoCliStatus
              ? accounts.ecoCliStatus({ refresh: new URL(req.url ?? '/', 'http://localhost').searchParams.get('refresh') === '1' })
              : detectOctoCli(),
            fallback: 'eco_unavailable',
          },
          {
            match: target === path + '/eco/check-update',
            run: () => typeof accounts.checkEcoCliUpdate === 'function'
              ? accounts.checkEcoCliUpdate()
              : checkOctoCliUpdate({ currentVersion: detectOctoCli().version ?? null }),
            fallback: 'eco_unavailable',
          },
          {
            match: target === path + '/config/export',
            check: () => typeof accounts.exportConfig === 'function' || 'accounts_unavailable',
            run: () => accounts.exportConfig(),
            fallback: 'accounts_unavailable',
          },
          {
            match: /^\/api\/dsh-channel-octo\/accounts\/(legacy|[a-f0-9-]{36})\/telemetry$/.exec(target),
            check: () => typeof accounts.telemetry === 'function' || 'telemetry_unavailable',
            run: m => accounts.telemetry(m[1]),
            fallback: 'telemetry_unavailable',
          },
          {
            match: overridesRoute,
            check: () => typeof accounts.listOverrides === 'function' || 'accounts_unavailable',
            run: m => accounts.listOverrides(m[1]),
            fallback: 'accounts_unavailable',
          },
          {
            match: /^\/api\/dsh-channel-octo\/accounts\/(legacy|[a-f0-9-]{36})\/channels$/.exec(target),
            check: () => typeof accounts.listChannels === 'function' || 'accounts_unavailable',
            run: m => accounts.listChannels(m[1], {
              refresh: new URL(req.url ?? '/', 'http://localhost').searchParams.get('refresh') === '1',
            }),
            fallback: 'accounts_unavailable',
          },
          {
            match: proactiveRoutesRoute,
            check: () => typeof accounts.listProactiveRoutes === 'function' || 'accounts_unavailable',
            run: m => accounts.listProactiveRoutes(m[1]),
            fallback: 'accounts_unavailable',
          },
          {
            match: accountInstructions && !accountInstructions[2] ? accountInstructions : null,
            run: m => accounts.accountWorkspaceInstructions(m[1]),
            fallback: 'instruction_unavailable',
            redact: false,
          },
          {
            match: /^\/api\/dsh-channel-octo\/accounts\/(legacy|[a-f0-9-]{36})\/reviews$/.exec(target),
            check: () => typeof accounts.listReviews === 'function' || 'reviews_unavailable',
            run: m => accounts.listReviews(m[1]),
            fallback: 'reviews_unavailable',
          },
          {
            match: instructions && !instructions[2] ? instructions : null,
            run: m => accounts.workspaceInstructions(m[1]),
            fallback: 'instruction_unavailable',
            redact: false,
          },
        ]
        for (const route of guardedGets) {
          if (!route.match) continue
          if (!trustedEditor) return send(403, { error: 'forbidden' })
          if (route.check) {
            const ok = route.check()
            if (ok !== true) return send(503, { error: ok })
          }
          try {
            const result = await route.run(route.match)
            return send(200, route.redact === false ? result : redactSecrets(result))
          } catch (error) {
            return replyError(send, error, route.fallback)
          }
        }
      }
      if (req.method === 'GET' && assistant) {
        try { return send(200, accounts.assistantDetail(assistant[1])) }
        catch { return send(404, { error: 'assistant_not_found' }) }
      }
      if (!['POST', 'PUT'].includes(req.method)) return send(404, { error: 'not_found' })
      if (!trustedEditor
        || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return send(403, { error: 'forbidden' })
      try {
        if (req.method === 'PUT' && accountInstructions?.[2]) {
          const input = await body(req, 210_000)
          try { return send(200, await accounts.saveAccountWorkspaceInstruction(accountInstructions[1], accountInstructions[2], input)) }
          catch (error) {
            const code = Object.hasOwn(accountErrors, error?.message) ? error.message : 'instruction_unavailable'
            return send(accountErrors[code], { error: code })
          }
        }
        if (req.method === 'PUT' && instructions?.[2]) {
          const input = await body(req, 210_000)
          try { return send(200, await accounts.saveWorkspaceInstruction(instructions[1], instructions[2], input)) }
          catch (error) {
            const code = Object.hasOwn(accountErrors, error?.message) ? error.message : 'instruction_unavailable'
            return send(accountErrors[code], { error: code })
          }
        }
        const creatingAssistant = req.method === 'POST' && target === path + '/assistants'
        const editingAssistant = req.method === 'PUT' && assistant
        const savingAccount = req.method === 'POST' && target === path + '/accounts'
          || req.method === 'PUT' && /^\/api\/dsh-channel-octo\/accounts\/(legacy|[a-f0-9-]{36})$/.test(target)
        const input = await body(req, creatingAssistant || editingAssistant || savingAccount ? 110_000 : undefined)
        if (req.method === 'PUT' && target === path + '/server') return send(200, await accounts.saveServer(input))
        if (creatingAssistant || editingAssistant) return send(200, await accounts.saveAssistant(assistant?.[1], input))
        if (req.method === 'POST' && target === path + '/accounts/verify') {
          return send(200, await accounts.verify(input?.token, input?.accountId))
        }
        if (req.method === 'POST' && target === path + '/eco/install') {
          if (typeof accounts.installEcoCli !== 'function') return send(503, { error: 'eco_unavailable' })
          return send(200, redactSecrets(await accounts.installEcoCli()))
        }
        if (req.method === 'POST' && target === path + '/eco/apply-workspace') {
          if (typeof accounts.applyEcoToAccountWorkspace !== 'function') return send(503, { error: 'eco_unavailable' })
          const targetIds = Array.isArray(input?.accountIds) ? input.accountIds : input?.accountId
          return send(200, redactSecrets(await accounts.applyEcoToAccountWorkspace(targetIds)))
        }
        if (req.method === 'POST' && target === path + '/eco/skill-snippet') {
          const kind = input?.kind === 'agents' ? 'agents' : 'skill'
          const includeDomains = Array.isArray(input?.includeDomains) ? input.includeDomains.filter(item => typeof item === 'string') : undefined
          if (typeof accounts.ecoSkillSnippet === 'function') {
            const out = await accounts.ecoSkillSnippet(input?.accountId, kind, { includeDomains })
            return send(200, redactSecrets(typeof out === 'string' ? { kind, snippet: out } : { kind, ...out }))
          }
          const status = typeof accounts.ecoCliStatus === 'function' ? await accounts.ecoCliStatus() : detectOctoCli()
          const snippet = kind === 'agents'
            ? generateEcoAgentsSnippet({ ...status, includeDomains })
            : generateEcoSkillSnippet({ ...status, includeDomains })
          return send(200, { kind, snippet })
        }
        if (req.method === 'POST' && target === path + '/config/import') {
          if (typeof accounts.importConfig !== 'function') return send(503, { error: 'accounts_unavailable' })
          return send(200, redactSecrets(await accounts.importConfig(input)))
        }
        if (req.method === 'POST' && target === path + '/upgrade-check') {
          if (typeof accounts.upgradeCheck !== 'function') return send(503, { error: 'upgrade_check_unavailable' })
          return send(200, redactSecrets(await accounts.upgradeCheck(input?.accountId, { backup: input?.backup === true })))
        }
        if (req.method === 'PUT' && overridesRoute) {
          if (typeof accounts.saveOverride !== 'function') return send(503, { error: 'accounts_unavailable' })
          return send(200, redactSecrets(await accounts.saveOverride(overridesRoute[1], input)))
        }
        if (req.method === 'PUT' && proactiveRoutesRoute) {
          if (typeof accounts.saveProactiveRoute !== 'function') return send(503, { error: 'accounts_unavailable' })
          return send(200, redactSecrets(await accounts.saveProactiveRoute(proactiveRoutesRoute[1], input)))
        }
        const proactivePushRoute = /^\/api\/dsh-channel-octo\/accounts\/(legacy|[a-f0-9-]{36})\/proactive-push$/.exec(target)
        if (req.method === 'POST' && proactivePushRoute) {
          if (typeof accounts.proactivePush !== 'function') return send(503, { error: 'accounts_unavailable' })
          return send(200, redactSecrets(await accounts.proactivePush(proactivePushRoute[1], input)))
        }
        const reviewAction = /^\/api\/dsh-channel-octo\/accounts\/(legacy|[a-f0-9-]{36})\/reviews\/([1-9]\d{0,15})$/.exec(target)
        if (req.method === 'POST' && reviewAction) {
          if (typeof accounts.disposeReview !== 'function') return send(503, { error: 'reviews_unavailable' })
          const action = input?.action
          if (!['archive', 'dismiss', 'requeue'].includes(action)) return send(400, { error: 'invalid_review_action' })
          return send(200, redactSecrets(await accounts.disposeReview(reviewAction[1], Number(reviewAction[2]), action)))
        }
        const match = /^\/api\/dsh-channel-octo\/accounts\/(legacy|[a-f0-9-]{36})(?:\/(settings|state|diagnose|doctor|reconnect|remove|commands|webhooks))?$/.exec(target)
        if (req.method === 'POST' && match?.[2] === 'webhooks') {
          const controller = new AbortController()
          const disconnected = () => { if (!res.writableEnded) controller.abort() }
          res.once?.('close', disconnected)
          if (res.destroyed) disconnected()
          const rejection = () => hostRequestRejection(ctx, gateCtx, req, peer)
          const authorized = () => !controller.signal.aborted && rejection() === undefined
          try {
            const result = await accounts.manageWebhooks(match[1], input, controller.signal, authorized)
            // Recheck the host session before disclosing a one-time credential.
            if (controller.signal.aborted) return
            const rejected = rejection()
            return rejected === undefined ? send(200, result) : send(rejected, { error: 'authentication_required' })
          } catch (error) {
            if (controller.signal.aborted) return
            const rejected = rejection()
            if (rejected !== undefined) return send(rejected, { error: 'authentication_required' })
            throw error
          } finally { res.off?.('close', disconnected) }
        }
        if (req.method === 'PUT' && (target === path + '/settings' || match?.[2] === 'settings')) {
          return send(200, await accounts.saveRules(match?.[1], input))
        }
        if (req.method === 'PUT' && match?.[2] === 'state') return send(200, await accounts.setEnabled(match[1], input))
        if (req.method === 'POST' && match?.[2] === 'diagnose') return send(200, await accounts.diagnose(match[1]))
        if (req.method === 'POST' && match?.[2] === 'doctor') {
          if (typeof accounts.doctor !== 'function') return send(503, { error: 'doctor_unavailable' })
          return send(200, redactSecrets(await accounts.doctor(match[1])))
        }
        if (req.method === 'POST' && match?.[2] === 'reconnect') return send(200, await accounts.reconnect(match[1], input))
        if (req.method === 'POST' && match?.[2] === 'remove') return send(200, await accounts.remove(match[1], input))
        if (req.method === 'POST' && match?.[2] === 'commands') return send(200, await accounts.updateBotCommands(match[1], input))
        if (req.method === 'POST' && target === path + '/accounts' || req.method === 'PUT' && match && !match[2]) {
          return send(200, await accounts.save(match?.[1], input))
        }
        return send(404, { error: 'not_found' })
      } catch (error) {
        return replyError(send, error, 'invalid_settings')
      }
    } catch { return send(500, { error: 'channel_status_unavailable' }) }
  } })
  return () => {
    try { disposeRoute?.() } finally {
      gateCtx = undefined
      try { Promise.resolve(gateScope?.dispose?.()).catch(() => {}) } catch {}
    }
  }
}
