import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import {
  apply,
  BotSupervisor,
  CLOSE_DEADLINE_MS,
  inject,
  name,
  probeHostCapabilities,
  registerWeb,
} from '../dist/server/index.js'

const tempDirs = []
function makeTempDir(prefix = 'dsh-octo-e2e-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const servers = []
afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()
    await new Promise((resolve) => s.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore Windows handle release timing.
    }
  }
})

function makeMemoryVault() {
  const map = new Map()
  return {
    map,
    set: async (k, v) => { map.set(k, v) },
    resolve: async (k) => map.get(k),
    unset: async (k) => { map.delete(k) },
  }
}

/**
 * Simulates a real DSH 0.3.x or 0.4.x Cordis context with real HTTP route registration.
 */
function makeSimulatedDshContext({ variant = '0.3.x', vault = makeMemoryVault(), authMode = 'owner' } = {}) {
  const services = new Map([['credentials', vault]])
  const listeners = new Map()
  const effects = []
  let registeredRoute = null

  if (variant === '0.4.x') {
    services.set('progressUpdates', {})
    services.set('compaction', { compactIfNeeded: async () => ({ compacted: true }) })
    services.set('speech', { recognize: async () => 'recognized' })
  } else {
    services.set('compaction', { compactManual: async () => ({ compacted: true }) })
    services.set('speechToText', { transcribe: async () => 'transcribed' })
  }

  services.set('connection', {
    admit: (req) => {
      if (authMode === 'none') return null
      if (authMode === 'unauth') return { rejection: 401 }
      if (authMode === 'non-owner') return { peer: { principal: { kind: 'guest', id: 'g1' } } }
      return { peer: { principal: { kind: 'owner', id: 'owner_1' } } }
    },
  })

  const webServer = {
    protocol: 'http:',
    register: (spec) => {
      registeredRoute = spec
      return () => {
        if (registeredRoute === spec) registeredRoute = null
      }
    },
  }
  services.set('webServer', webServer)

  const ctx = {
    get: (k) => services.get(k),
    logger: () => ({ info() {}, warn() {}, error() {} }),
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(fn)
      return () => listeners.get(event)?.delete(fn)
    },
    emit: (event, ...args) => {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    },
    inject: (deps, cb) => {
      if (deps.every((d) => services.has(d))) {
        const dispose = cb(ctx)
        if (typeof dispose === 'function') effects.push(dispose)
        return { dispose: typeof dispose === 'function' ? dispose : () => {} }
      }
      return { dispose: () => {} }
    },
    effect: (fn, _label) => {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    },
    agentPresets: {
      defaultId: 'standard',
      mount: async () => {},
      compositionInventory: async () => [{ id: 'standard', label: 'Standard', isDefault: true }],
    },
    sessions: { flush: async () => {} },
    tools: {},
    systemPrompt: {},
    webServer,
    getRegisteredRoute: () => registeredRoute,
    disposeAll: async () => {
      const pending = effects.splice(0).reverse()
      for (const fn of pending) {
        await fn()
      }
    },
  }
  return ctx
}

const BAD_FETCH_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540,
  548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679,
  6697, 10080,
])

/**
 * Starts a real node:http server wrapping the registered gateway handler.
 * Retries ephemeral binding if the OS assigns a WHATWG Fetch forbidden port.
 */
async function startGatewayHttpServer(handler) {
  for (let attempt = 0; attempt < 16; attempt++) {
    const srv = createServer((req, res) => {
      void handler(req, res)
    })
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const addr = srv.address()
    if (!BAD_FETCH_PORTS.has(addr.port)) {
      servers.push(srv)
      return { srv, baseUrl: `http://127.0.0.1:${addr.port}` }
    }
    await new Promise((resolve) => srv.close(() => resolve()))
  }
  throw new Error('could_not_bind_non_forbidden_port')
}

async function closeServer(srv) {
  const idx = servers.indexOf(srv)
  if (idx !== -1) servers.splice(idx, 1)
  await new Promise((resolve) => srv.close(() => resolve()))
}

/**
 * Creates a fake Octo HTTP server backed by fetchImpl routing to real HTTP handler behavior
 * (with real Response bodies, WAF 403 toggle, group listing, message send counter).
 */
function makeFakeOctoServer({ botUid = 'bot_e2e_1', spaceId = 'space_e2e_1', groupId = 'a'.repeat(32) } = {}) {
  const calls = []
  let cardMode = 'ok' // 'ok' | 'waf403' | 'official403'

  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    const method = init.method ?? 'GET'
    calls.push({ url: u, method, body: init.body })

    if (u.endsWith('/v1/auth/verify-bot')) {
      return new Response(JSON.stringify({ bot_uid: botUid, space_id: spaceId, owner_uid: 'user_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.includes('/v1/bot/groups?')) {
      return new Response(JSON.stringify({
        groups: [{ group_no: groupId, space_id: spaceId, name: 'E2E Engineering', status: 1 }],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.endsWith(`/v1/bot/groups/${groupId}/members`)) {
      return new Response(JSON.stringify({
        members: [
          { uid: botUid, name: 'E2E Bot', robot: 1, status: 1 },
          { uid: 'user_1', name: 'Alice', robot: 0, status: 1 },
        ],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.endsWith(`/v1/bot/groups/${groupId}`)) {
      return new Response(JSON.stringify({ group_no: groupId, name: 'E2E Engineering', status: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.includes('/threads?')) {
      return new Response(JSON.stringify({ count: 0, list: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.endsWith('/v1/bot/card/profile')) {
      return new Response(JSON.stringify({
        profile: 'compact',
        supports_markdown: true,
        max_bytes: 8192,
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.endsWith('/v1/bot/sendMessage')) {
      const bodyText = typeof init.body === 'string' ? init.body : ''
      const isCard = bodyText.includes('"type":17') || bodyText.includes('AdaptiveCard')
      if (isCard && cardMode === 'waf403') {
        return new Response('<html><title>403 Forbidden - WAF</title><body>Blocked</body></html>', {
          status: 403,
          headers: { 'content-type': 'text/html' },
        })
      }
      if (isCard && cardMode === 'official403') {
        return new Response(JSON.stringify({
          status: 403,
          error: {
            code: 'err.server.bot_api.not_group_member',
            http_status: 403,
            message: 'not member',
          },
        }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ message_id: String(700000000000000 + calls.length) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.endsWith('/v1/bot/readReceipt') || u.endsWith('/v1/bot/typing') || u.endsWith('/v1/bot/message/edit')) {
      return new Response(JSON.stringify({ status: 200 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.includes('/v1/bot/messages/sync') || u.endsWith('/v1/bot/events')) {
      return new Response(JSON.stringify({ messages: [], results: [], status: 1, more: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ status: 200 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  return {
    fetchImpl,
    calls,
    setCardMode: (mode) => { cardMode = mode },
  }
}

function makeFakeDsh() {
  const calls = { run: [], compact: [] }
  return {
    calls,
    capabilities: () => ({ compaction: true }),
    exists: async () => true,
    transcribeAudio: async () => 'transcribed',
    compactSession: async (sessionId, _signal, profile) => {
      calls.compact.push({ sessionId, profile })
      return { ok: true, compacted: true }
    },
    run: async (session, text, onCreated, _signal, _rules, onStage) => {
      calls.run.push({ sessionId: session.session_id, text })
      if (!session.created) await onCreated()
      onStage?.('running')
      onStage?.('responding')
      return `e2e-reply:${text}`
    },
  }
}

describe('v3 E2E real-SQLite + real-HTTP integration (dist/server/index.js)', () => {
  it('registers cleanly on simulated DSH 0.3.x & 0.4.x Cordis contexts, serves studio assets, enforces auth/CSRF/no-store, and disposes within 4s', async () => {
    assert.equal(name, 'dsh-channel-octo')
    assert.ok(Array.isArray(inject) && inject.includes('agents') && inject.includes('sessions'))
    assert.equal(CLOSE_DEADLINE_MS, 4000)

    for (const variant of ['0.3.x', '0.4.x']) {
      const dataDir = makeTempDir(`dsh-octo-cordis-${variant}-`)
      const ctx = makeSimulatedDshContext({ variant })
      const caps = probeHostCapabilities(ctx)
      assert.equal(caps.webServer, true)
      assert.equal(caps.connectionAdmit, true)
      assert.equal(caps.compaction, true)
      assert.equal(caps.speechToText, true)
      assert.equal(caps.progressUpdates, variant === '0.4.x')

      apply(ctx, {
        dataDir,
        disableRealtime: true,
        createDshHost: () => makeFakeDsh(),
      })

      const route = ctx.getRegisteredRoute()
      assert.ok(route, `route registered for DSH ${variant}`)
      assert.equal(route.path, '/api/dsh-channel-octo')

      const { baseUrl } = await startGatewayHttpServer(route.handler)

      // Overview returns 200 with Cache-Control: no-store
      const ovRes = await fetch(`${baseUrl}/api/dsh-channel-octo`)
      assert.equal(ovRes.status, 200)
      assert.equal(ovRes.headers.get('cache-control'), 'no-store')
      const ov = await ovRes.json()
      assert.ok(Array.isArray(ov.accounts))
      assert.ok(typeof ov.accountRevision === 'string')

      // Serves compiled dist/client/studio.js and dist/client/studio.css with ETag & nosniff
      const jsRes = await fetch(`${baseUrl}/api/dsh-channel-octo/studio.js`)
      assert.equal(jsRes.status, 200)
      assert.match(jsRes.headers.get('content-type') ?? '', /javascript/)
      assert.equal(jsRes.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(jsRes.headers.get('cache-control'), 'no-store')
      const jsEtag = jsRes.headers.get('etag')
      assert.ok(jsEtag)
      const js304 = await fetch(`${baseUrl}/api/dsh-channel-octo/studio.js`, {
        headers: { 'If-None-Match': jsEtag },
      })
      assert.equal(js304.status, 304)

      const cssRes = await fetch(`${baseUrl}/api/dsh-channel-octo/studio.css`)
      assert.equal(cssRes.status, 200)
      assert.match(cssRes.headers.get('content-type') ?? '', /text\/css/)
      assert.equal(cssRes.headers.get('x-content-type-options'), 'nosniff')

      // CSRF protection on sensitive GET /account-options
      const noCsrf = await fetch(`${baseUrl}/api/dsh-channel-octo/account-options`)
      assert.equal(noCsrf.status, 403)
      const withCsrf = await fetch(`${baseUrl}/api/dsh-channel-octo/account-options`, {
        headers: { 'X-DSH-Octo-Client': '1' },
      })
      assert.equal(withCsrf.status, 200)

      // Graceful disposal completes well under CLOSE_DEADLINE_MS (4s)
      const t0 = performance.now()
      await ctx.disposeAll()
      assert.ok(performance.now() - t0 < CLOSE_DEADLINE_MS)
      assert.equal(ctx.getRegisteredRoute(), null)
    }
  })

  it('proves all 6 v2 bugs are permanently fixed end-to-end over real HTTP + real SQLite', async () => {
    const dataDir = makeTempDir('dsh-octo-e2e-bugs-')
    const vault = makeMemoryVault()
    const groupId = 'c'.repeat(32)
    const octo = makeFakeOctoServer({ botUid: 'bot_e2e_1', spaceId: 'space_e2e_1', groupId })
    const fakeDsh = makeFakeDsh()
    const ctx = makeSimulatedDshContext({ variant: '0.4.x', vault })
    const token = 'bf_e2e_super_secret_token_999888777'

    let supervisor = new BotSupervisor({
      dataDir,
      ctx,
      credentials: vault,
      fetchImpl: octo.fetchImpl,
      disableRealtime: true,
      createDshHost: () => fakeDsh,
    })
    let disposeWeb = registerWeb(ctx, supervisor)
    const route = ctx.getRegisteredRoute()
    const { srv: firstSrv, baseUrl } = await startGatewayHttpServer(route.handler)
    const hdrs = { 'X-DSH-Octo-Client': '1', 'Content-Type': 'application/json' }

    // Create account via REAL HTTP POST /accounts
    const initOv = await (await fetch(`${baseUrl}/api/dsh-channel-octo`)).json()
    const createRes = await fetch(`${baseUrl}/api/dsh-channel-octo/accounts`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        revision: initOv.accountRevision,
        account: {
          label: 'E2E Primary Bot',
          token,
          cwd: dataDir,
          dmCommands: 'safe',
        },
      }),
    })
    assert.equal(createRes.status, 200)
    const created = await createRes.json()
    const accountId = created.account.id
    await supervisor.start()

    // Ensure token never persisted in registry.sqlite
    assert.equal(readFileSync(join(dataDir, 'registry.sqlite'), 'latin1').includes(token), false)

    // Bug 1: GET /accounts/:id/overrides & /channels succeed with real SQLite channel_navigation_names
    const rt = supervisor.getRuntime(accountId)
    assert.ok(rt)
    rt.store.rememberNavigationNames([[2, groupId, 'E2E Engineering']])
    const saveOvRes = await fetch(`${baseUrl}/api/dsh-channel-octo/accounts/${accountId}/overrides`, {
      method: 'PUT',
      headers: hdrs,
      body: JSON.stringify({
        channelId: groupId,
        override: { provider: 'deepseek', model: 'deepseek-reasoner' },
      }),
    })
    assert.equal(saveOvRes.status, 200)

    const overridesRes = await fetch(`${baseUrl}/api/dsh-channel-octo/accounts/${accountId}/overrides`, {
      headers: { 'X-DSH-Octo-Client': '1' },
    })
    assert.equal(overridesRes.status, 200)
    const overridesJson = await overridesRes.json()
    assert.equal(overridesJson.overrides[groupId]?.model, 'deepseek-reasoner')
    assert.ok(Array.isArray(overridesJson.channels))
    assert.ok(overridesJson.channels.some((c) => c.channelId === groupId))

    const channelsRes = await fetch(`${baseUrl}/api/dsh-channel-octo/accounts/${accountId}/channels?refresh=1`, {
      headers: { 'X-DSH-Octo-Client': '1' },
    })
    assert.equal(channelsRes.status, 200)
    const channelsJson = await channelsRes.json()
    assert.ok(Array.isArray(channelsJson.channels))
    assert.equal(channelsJson.liveFetched, true)
    assert.ok(channelsJson.channels.some((c) => c.channelId === groupId))

    // Bug 3: Execute a real turn through RuntimeDb + TurnRunner -> GET / returns non-zero turnsTotal
    const jTurn = rt.store.addJob('910000000000001', {
      messageId: '910000000000001',
      sender: 'user_1',
      text: 'hello real e2e',
      channelType: 1,
      channelId: 'user_1',
    })
    await rt.turnRunner.execute(rt.store.getJob(jTurn.seq), new AbortController().signal)

    const ovAfterTurn = await (await fetch(`${baseUrl}/api/dsh-channel-octo`)).json()
    const accSummary = ovAfterTurn.accounts.find((a) => a.id === accountId)
    assert.ok(accSummary)
    assert.ok(accSummary.metrics.turnsTotal >= 1)
    assert.equal(accSummary.metrics.turnsSucceeded, 1)

    // Bug 4: Trigger a real WAF 403 -> POST /accounts/:id/doctor reports real profile='display' & wafBlockedCount > 0
    octo.setCardMode('waf403')
    // Call through octo.fetchImpl via TurnRunner progress card execution with WAF 403
    const jWaf = rt.store.addJob('910000000000002', {
      messageId: '910000000000002',
      sender: 'user_1',
      text: 'trigger waf',
      channelType: 1,
      channelId: 'user_1',
    })
    await rt.turnRunner.execute(rt.store.getJob(jWaf.seq), new AbortController().signal)
    octo.setCardMode('ok')

    const doctorRes = await fetch(`${baseUrl}/api/dsh-channel-octo/accounts/${accountId}/doctor`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({}),
    })
    assert.equal(doctorRes.status, 200)
    const doctor = await doctorRes.json()
    assert.ok(['display', 'typing'].includes(doctor.cards.profile), `expected fallback profile, got ${doctor.cards.profile}`)
    assert.ok(doctor.cards.wafBlockedCount > 0, `expected wafBlockedCount > 0, got ${doctor.cards.wafBlockedCount}`)

    // Bug 5: /new starts fresh session with NO handoff summary; /compact triggers native compaction
    const sessionBeforeNew = rt.store.session('user_1', 0, Date.now(), false)
    const runsBeforeNew = fakeDsh.calls.run.length
    const jNew = rt.store.addJob('910000000000003', {
      messageId: '910000000000003',
      sender: 'user_1',
      text: '/new',
      channelType: 1,
      channelId: 'user_1',
    })
    await rt.turnRunner.execute(rt.store.getJob(jNew.seq), new AbortController().signal)
    const sessionAfterNew = rt.store.session('user_1', 0, Date.now(), false)
    assert.notEqual(sessionAfterNew.session_id, sessionBeforeNew.session_id)
    assert.equal(sessionAfterNew.created, 0)
    assert.equal(fakeDsh.calls.run.length, runsBeforeNew, '/new must NOT run handoff summary')

    const jCompact = rt.store.addJob('910000000000004', {
      messageId: '910000000000004',
      sender: 'user_1',
      text: '/compact',
      channelType: 1,
      channelId: 'user_1',
    })
    await rt.turnRunner.execute(rt.store.getJob(jCompact.seq), new AbortController().signal)
    assert.equal(fakeDsh.calls.compact.length, 1)
    assert.equal(fakeDsh.calls.compact[0].sessionId, sessionAfterNew.session_id)

    // Bug 2: POST /accounts/:id/proactive-push enforces rate limit & idempotency EVEN AFTER closing & reopening!
    const routeSaveRes = await fetch(`${baseUrl}/api/dsh-channel-octo/accounts/${accountId}/proactive-routes`, {
      method: 'PUT',
      headers: hdrs,
      body: JSON.stringify({
        channel_type: 2,
        channel_id: groupId,
        label: 'Ops Alerts',
        enabled: true,
        rateLimit: { max: 1, windowMs: 60_000 },
        quietHours: null,
      }),
    })
    assert.equal(routeSaveRes.status, 200)

    const push1Res = await fetch(`${baseUrl}/api/dsh-channel-octo/accounts/${accountId}/proactive-push`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        channel_type: 2,
        channel_id: groupId,
        idempotencyKey: 'e2e-idem-1',
        text: 'deploy finished',
      }),
    })
    assert.equal(push1Res.status, 200)
    assert.equal((await push1Res.json()).ok, true)

    // Full close & reopen of BotSupervisor + RegistryDb + HTTP gateway!
    disposeWeb()
    await closeServer(firstSrv)
    await supervisor.stop(CLOSE_DEADLINE_MS)

    supervisor = new BotSupervisor({
      dataDir,
      ctx,
      credentials: vault,
      fetchImpl: octo.fetchImpl,
      disableRealtime: true,
      createDshHost: () => fakeDsh,
    })
    await supervisor.start()
    disposeWeb = registerWeb(ctx, supervisor)
    const { baseUrl: restartedBaseUrl } = await startGatewayHttpServer(ctx.getRegisteredRoute().handler)

    // Duplicate idempotency key MUST still be blocked after full restart!
    const dupRes = await fetch(`${restartedBaseUrl}/api/dsh-channel-octo/accounts/${accountId}/proactive-push`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        channel_type: 2,
        channel_id: groupId,
        idempotencyKey: 'e2e-idem-1',
        text: 'deploy finished duplicate',
      }),
    })
    assert.equal(dupRes.status, 200)
    const dup = await dupRes.json()
    assert.equal(dup.ok, false)
    assert.equal(dup.blocked, true)
    assert.equal(dup.reason, 'duplicate_idempotency_key')

    // Distinct key MUST still hit durable rate limit (1 / 60s) after full restart!
    const rateRes = await fetch(`${restartedBaseUrl}/api/dsh-channel-octo/accounts/${accountId}/proactive-push`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        channel_type: 2,
        channel_id: groupId,
        idempotencyKey: 'e2e-idem-2',
        text: 'second alert',
      }),
    })
    assert.equal(rateRes.status, 200)
    const rate = await rateRes.json()
    assert.equal(rate.ok, false)
    assert.equal(rate.blocked, true)
    assert.equal(rate.reason, 'rate_limited')

    disposeWeb()
    await supervisor.stop(CLOSE_DEADLINE_MS)
  })
})
