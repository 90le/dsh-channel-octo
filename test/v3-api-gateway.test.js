import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { registerWeb, SseBus, API_BASE, DEFAULT_BODY_LIMIT, LARGE_BODY_LIMIT } from '../src/api/index.ts'

const ACC_ID = '11111111-2222-3333-4444-555555555555'
const FAKE_BF_TOKEN = 'bf_secretTokenValue1234567890'
const FAKE_APP_TOKEN = 'app_secretTokenValue0987654321'

const OWNER_PEER = { principal: { kind: 'owner', id: 'owner-1' } }
const GUEST_PEER = { principal: { kind: 'guest', id: 'guest-1' } }

function makeReq({
  method = 'GET',
  url = API_BASE,
  headers = {},
  body,
} = {}) {
  const payload = body === undefined
    ? undefined
    : typeof body === 'string'
      ? body
      : JSON.stringify(body)
  const buf = payload === undefined ? Buffer.alloc(0) : Buffer.from(payload, 'utf8')
  const normalizedHeaders = {}
  for (const [k, v] of Object.entries(headers)) {
    normalizedHeaders[k.toLowerCase()] = v
  }
  const stream = Readable.from(buf.length ? [buf] : [])
  stream.method = method
  stream.url = url
  stream.headers = normalizedHeaders
  stream.socket = { encrypted: false }
  return stream
}

function makeRes() {
  const emitter = new EventEmitter()
  const chunks = []
  let statusCode = 0
  let responseHeaders = {}
  const res = emitter
  res.writableEnded = false
  res.destroyed = false
  res.writeHead = (code, headers = {}) => {
    statusCode = code
    responseHeaders = { ...headers }
    return res
  }
  res.write = (chunk) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    return true
  }
  res.end = (chunk) => {
    if (chunk !== undefined) res.write(chunk)
    res.writableEnded = true
    res.emit('close')
    return res
  }
  res.getHeader = (name) => {
    const target = name.toLowerCase()
    for (const [k, v] of Object.entries(responseHeaders)) {
      if (k.toLowerCase() === target) return v
    }
    return undefined
  }
  res.json = () => JSON.parse(chunks.join(''))
  Object.defineProperties(res, {
    status: { get: () => statusCode },
    headers: { get: () => responseHeaders },
    text: { get: () => chunks.join('') },
  })
  return res
}

function createHostCtx({
  admit,
  legacyRequestRejection,
  injectAsync = false,
} = {}) {
  let registered = null
  let disposed = false
  let scopeDisposed = false
  let routeDisposed = false
  let triggerInject = null

  const connection = {}
  if (admit !== undefined) connection.admit = admit
  if (legacyRequestRejection !== undefined) connection.requestRejection = legacyRequestRejection

  const services = new Map()
  if (admit !== undefined || legacyRequestRejection !== undefined) {
    services.set('connection', connection)
  }

  const ctx = {
    get(name) { return services.get(name) },
    logger() { return { info() {}, warn() {}, error() {} } },
    on() { return () => {} },
    webServer: {
      protocol: 'http:',
      register(spec) {
        registered = spec
        return () => { routeDisposed = true }
      },
    },
    inject(_deps, cb) {
      const loginCtx = {
        get(name) { return services.get(name) },
      }
      if (injectAsync) {
        triggerInject = () => cb(loginCtx)
      } else {
        cb(loginCtx)
      }
      return { dispose() { scopeDisposed = true } }
    },
  }

  return {
    ctx,
    get registered() { return registered },
    get scopeDisposed() { return scopeDisposed },
    get routeDisposed() { return routeDisposed },
    get disposed() { return disposed },
    runInject() { triggerInject?.() },
    async call(reqOpts, peer) {
      assert.ok(registered, 'route must be registered')
      const req = makeReq(reqOpts)
      const res = makeRes()
      await registered.handler(req, res, peer)
      return { req, res }
    },
  }
}

function makeMetrics(overrides = {}) {
  return {
    turnsTotal: 12,
    turnsSucceeded: 10,
    turnsFailed: 1,
    turnsStopped: 1,
    activeTurns: 0,
    avgTtftMs: 320,
    p95TtftMs: 650,
    avgDurationMs: 1400,
    p95DurationMs: 2800,
    wsReconnects: 0,
    wafBlocks: 1,
    rateLimited429Count: 0,
    contextTruncations: 0,
    questionWaits: 0,
    approvalWaits: 0,
    compactions: 0,
    reviewCount: 2,
    ...overrides,
  }
}

function makeOverview(extra = {}) {
  return {
    version: 3,
    uiVersion: 'placeholder',
    accountRevision: 'rev-1',
    canManage: true,
    credentialAvailable: true,
    server: {
      current: 'https://im.deepminer.com.cn/api',
      pending: 'https://im.deepminer.com.cn/api',
      default: 'https://im.deepminer.com.cn/api',
    },
    accounts: [{
      id: ACC_ID,
      label: 'Primary Bot',
      enabled: true,
      status: 'online',
      botUid: 'bot_123',
      spaceId: 'space_1',
      botKind: 'user',
      cwd: '/tmp/ws',
      transport: 'websocket',
      provider: 'deepseek',
      model: 'deepseek-chat',
      reasoningEffort: 'medium',
      permission: 'standard',
      agentPreset: 'standard',
      toolScope: 'private',
      idleMinutes: 30,
      progressExpansion: 'collapsed',
      sendMode: 'queue',
      dmCommands: 'safe',
      groupCommands: 'safe',
      allowFiles: true,
      autoTranscribeVoice: false,
      senderPolicy: 'octo',
      allowedUids: [],
      revision: 'rev-1',
      config: null,
      metrics: makeMetrics(),
    }],
    conversations: [],
    ...extra,
  }
}

function createMockApp(overrides = {}) {
  const calls = []
  let eventListener = null
  const app = {
    overviewVersion: 3,
    calls,
    emit(event) { eventListener?.(event) },
    reconcileSessions() { calls.push(['reconcileSessions']) },
    refreshNavigation() { calls.push(['refreshNavigation']) },
    overview() { return makeOverview() },
    subscribeEvents(fn) {
      eventListener = fn
      return () => { if (eventListener === fn) eventListener = null }
    },
    options() {
      return { models: [], agentPresets: [], workspaces: [], policies: [] }
    },
    saveServer(input) { calls.push(['saveServer', input]); return { ok: true, endpoint: input.endpoint } },
    verify(token, accountId) {
      calls.push(['verify', accountId])
      return { ok: true, botUid: 'bot_123', botKind: 'user', echo: token }
    },
    save(accountId, input) {
      calls.push(['save', accountId, input])
      return { ok: true, accountRevision: 'rev-2' }
    },
    setEnabled(accountId, input) {
      calls.push(['setEnabled', accountId, input])
      return { ok: true }
    },
    saveRules(accountId, input) {
      calls.push(['saveRules', accountId, input])
      return { ok: true }
    },
    reconnect(accountId, input) {
      calls.push(['reconnect', accountId, input])
      return { ok: true }
    },
    remove(accountId, input) {
      calls.push(['remove', accountId, input])
      return { ok: true }
    },
    diagnose(accountId) {
      calls.push(['diagnose', accountId])
      return { ok: true }
    },
    updateBotCommands(accountId, input) {
      calls.push(['updateBotCommands', accountId, input])
      return { ok: true }
    },
    accountWorkspaceInstructions(accountId) {
      calls.push(['accountWorkspaceInstructions', accountId])
      return {
        cwd: '/tmp/ws',
        files: {
          'AGENTS.md': { exists: true, text: `Rules with literal token=${FAKE_BF_TOKEN}`, version: 'v1', bytes: 42 },
          'SOUL.md': { exists: true, text: `Persona ${FAKE_APP_TOKEN}`, version: 'v2', bytes: 38 },
        },
      }
    },
    saveAccountWorkspaceInstruction(accountId, file, input) {
      calls.push(['saveAccountWorkspaceInstruction', accountId, file, input])
      return { exists: true, version: 'v3', bytes: Buffer.byteLength(input.text, 'utf8') }
    },
    listOverrides(accountId) {
      calls.push(['listOverrides', accountId])
      return { accountId, accountRevision: 'rev-1', overrides: {}, channels: [] }
    },
    saveOverride(accountId, input) {
      calls.push(['saveOverride', accountId, input])
      return { accountId, accountRevision: 'rev-2', overrides: {}, channels: [] }
    },
    listChannels(accountId, opts) {
      calls.push(['listChannels', accountId, opts])
      return { accountId, botKind: 'user', liveFetched: Boolean(opts?.refresh), channels: [] }
    },
    listProactiveRoutes(accountId) {
      calls.push(['listProactiveRoutes', accountId])
      return { accountId, accountRevision: 'rev-1', routes: [] }
    },
    saveProactiveRoute(accountId, input) {
      calls.push(['saveProactiveRoute', accountId, input])
      return { accountId, accountRevision: 'rev-2', routes: [] }
    },
    proactivePush(accountId, input) {
      calls.push(['proactivePush', accountId, input])
      return { ok: true, delivered: 1, mode: 'text', idempotencyKey: input.idempotencyKey }
    },
    telemetry(accountId) {
      calls.push(['telemetry', accountId])
      return {
        accountId,
        status: 'online',
        startedAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:01:00.000Z',
        metrics: makeMetrics(),
      }
    },
    doctor(accountId) {
      calls.push(['doctor', accountId])
      return {
        accountId,
        checkedAt: '2026-12-26T00:01:00.000Z',
        overall: 'ok',
        cards: { profile: 'compact', wafBlockedCount: 1 },
        checks: [{ id: 'cards', level: 'ok', title: 'Cards', detail: `token=${FAKE_BF_TOKEN}` }],
      }
    },
    listReviews(accountId) {
      calls.push(['listReviews', accountId])
      return { accountId, items: [] }
    },
    disposeReview(accountId, seq, action) {
      calls.push(['disposeReview', accountId, seq, action])
      return { ok: true, seq, action }
    },
    ecoCliStatus(opts) {
      calls.push(['ecoCliStatus', opts])
      return { available: true, version: '1.0.0', binaryPath: '/usr/local/bin/octo', managed: true, domains: [] }
    },
    checkEcoCliUpdate() {
      calls.push(['checkEcoCliUpdate'])
      return { currentVersion: '1.0.0', latestVersion: '1.1.0', updateAvailable: true }
    },
    installEcoCli() {
      calls.push(['installEcoCli'])
      return { available: true, version: '1.1.0', binaryPath: '/usr/local/bin/octo', managed: true, domains: [] }
    },
    applyEcoToWorkspaces(ids) {
      calls.push(['applyEcoToWorkspaces', ids])
      return { results: ids.map((accountId) => ({ accountId, ok: true })) }
    },
    ecoSkillSnippet(accountId, kind, opts) {
      calls.push(['ecoSkillSnippet', accountId, kind, opts])
      return { kind, snippet: '# octo skill' }
    },
    exportConfig() {
      calls.push(['exportConfig'])
      return { version: 3, botToken: FAKE_BF_TOKEN, note: `leak ${FAKE_APP_TOKEN}` }
    },
    importConfig(payload) {
      calls.push(['importConfig', payload])
      return { ok: true }
    },
    upgradeCheck(accountId, opts) {
      calls.push(['upgradeCheck', accountId, opts])
      return { idle: true, accounts: [] }
    },
    ...overrides,
  }
  return app
}

const TRUSTED_GET = { 'x-dsh-octo-client': '1', 'sec-fetch-site': 'same-origin' }
const TRUSTED_JSON = { ...TRUSTED_GET, 'content-type': 'application/json' }
const TEST_ASSETS = {
  js: 'export function createStudioApp() { return () => null }',
  css: ':root { --dsho-test: 1; }',
}

describe('v3 API gateway auth & security', () => {
  it('fails closed with 503 auth_unavailable when neither connection.admit nor peer exists', async () => {
    let legacyCalled = false
    const host = createHostCtx({
      legacyRequestRejection: () => {
        legacyCalled = true
        return undefined
      },
    })
    const app = createMockApp()
    const dispose = registerWeb(host.ctx, app, { assetLoader: () => TEST_ASSETS })
    try {
      const { res } = await host.call({ method: 'GET', url: API_BASE, headers: TRUSTED_GET })
      assert.equal(res.status, 503)
      assert.deepEqual(res.json(), { error: 'auth_unavailable' })
      assert.equal(res.getHeader('Cache-Control'), 'no-store')
      assert.equal(legacyCalled, false, 'must NEVER call legacy 0.2.x connection.requestRejection')
    } finally {
      dispose()
    }
  })

  it('enforces connection.admit 401/403 and non-owner peer rejection', async () => {
    const host401 = createHostCtx({ admit: () => ({ rejection: 401 }) })
    const dispose401 = registerWeb(host401.ctx, createMockApp(), { assetLoader: () => TEST_ASSETS })
    try {
      const { res } = await host401.call({ method: 'GET', url: API_BASE })
      assert.equal(res.status, 401)
      assert.deepEqual(res.json(), { error: 'authentication_required' })
      assert.equal(res.getHeader('Cache-Control'), 'no-store')
    } finally {
      dispose401()
    }

    const host403 = createHostCtx({ admit: () => ({ peer: GUEST_PEER }) })
    const dispose403 = registerWeb(host403.ctx, createMockApp(), { assetLoader: () => TEST_ASSETS })
    try {
      const { res } = await host403.call({ method: 'GET', url: API_BASE })
      assert.equal(res.status, 403)
      assert.deepEqual(res.json(), { error: 'forbidden' })
      assert.equal(res.getHeader('Cache-Control'), 'no-store')
    } finally {
      dispose403()
    }

    // Falls back to owner peer when connection.admit throws on un-injected context
    const hostFallback = createHostCtx({
      admit: () => { throw new Error('missing auth scope') },
    })
    const disposeFb = registerWeb(hostFallback.ctx, createMockApp(), { assetLoader: () => TEST_ASSETS })
    try {
      const bad = await hostFallback.call({ method: 'GET', url: API_BASE }, GUEST_PEER)
      assert.equal(bad.res.status, 403)
      assert.equal(bad.res.getHeader('Cache-Control'), 'no-store')

      const ok = await hostFallback.call({ method: 'GET', url: API_BASE }, OWNER_PEER)
      assert.equal(ok.res.status, 200)
      assert.equal(ok.res.getHeader('Cache-Control'), 'no-store')
    } finally {
      disposeFb()
    }
  })

  it('enforces CSRF header, Sec-Fetch-Site, and JSON Content-Type on sensitive GETs and mutations', async () => {
    const host = createHostCtx({ admit: () => ({ peer: OWNER_PEER }) })
    const dispose = registerWeb(host.ctx, createMockApp(), { assetLoader: () => TEST_ASSETS })
    try {
      const sensitiveGets = [
        `${API_BASE}/account-options`,
        `${API_BASE}/eco/cli-status`,
        `${API_BASE}/eco/check-update`,
        `${API_BASE}/config/export`,
        `${API_BASE}/accounts/${ACC_ID}/telemetry`,
        `${API_BASE}/accounts/${ACC_ID}/overrides`,
        `${API_BASE}/accounts/${ACC_ID}/channels`,
        `${API_BASE}/accounts/${ACC_ID}/proactive-routes`,
        `${API_BASE}/accounts/${ACC_ID}/reviews`,
        `${API_BASE}/accounts/${ACC_ID}/instructions`,
      ]
      for (const url of sensitiveGets) {
        const missingHeader = await host.call({ method: 'GET', url })
        assert.equal(missingHeader.res.status, 403, `expected 403 without CSRF header on ${url}`)
        assert.equal(missingHeader.res.getHeader('Cache-Control'), 'no-store')

        const crossSite = await host.call({
          method: 'GET',
          url,
          headers: { 'x-dsh-octo-client': '1', 'sec-fetch-site': 'cross-site' },
        })
        assert.equal(crossSite.res.status, 403, `expected 403 for cross-site on ${url}`)
        assert.equal(crossSite.res.getHeader('Cache-Control'), 'no-store')

        const sameSite = await host.call({
          method: 'GET',
          url,
          headers: { 'x-dsh-octo-client': '1', 'sec-fetch-site': 'same-site' },
        })
        assert.equal(sameSite.res.status, 403, `expected 403 for same-site on ${url}`)
      }

      // Cross-site blocked even on overview / studio assets / events
      for (const url of [API_BASE, `${API_BASE}/studio.js`, `${API_BASE}/events`]) {
        const { res } = await host.call({ method: 'GET', url, headers: { 'sec-fetch-site': 'cross-site' } })
        assert.equal(res.status, 403)
        assert.equal(res.getHeader('Cache-Control'), 'no-store')
      }

      // POST without Content-Type: application/json rejected
      const badCt = await host.call({
        method: 'POST',
        url: `${API_BASE}/accounts/${ACC_ID}/doctor`,
        headers: { ...TRUSTED_GET, 'content-type': 'text/plain' },
        body: '{}',
      })
      assert.equal(badCt.res.status, 403)
      assert.equal(badCt.res.getHeader('Cache-Control'), 'no-store')

      // POST without X-DSH-Octo-Client rejected
      const noClient = await host.call({
        method: 'POST',
        url: `${API_BASE}/accounts/${ACC_ID}/doctor`,
        headers: { 'content-type': 'application/json' },
        body: {},
      })
      assert.equal(noClient.res.status, 403)
      assert.equal(noClient.res.getHeader('Cache-Control'), 'no-store')
    } finally {
      dispose()
    }
  })

  it('rejects oversized bodies (>32 KiB default, >210 KiB for instructions/account saves) with 400', async () => {
    const host = createHostCtx({ admit: () => ({ peer: OWNER_PEER }) })
    const dispose = registerWeb(host.ctx, createMockApp(), { assetLoader: () => TEST_ASSETS })
    try {
      const tooBigDefault = JSON.stringify({ data: 'x'.repeat(DEFAULT_BODY_LIMIT + 10) })
      const r1 = await host.call({
        method: 'POST',
        url: `${API_BASE}/config/import`,
        headers: TRUSTED_JSON,
        body: tooBigDefault,
      })
      assert.equal(r1.res.status, 400)
      assert.equal(r1.res.getHeader('Cache-Control'), 'no-store')

      // >32 KiB but <=210 KiB allowed on instruction save
      const mediumInstruction = JSON.stringify({ text: 'a'.repeat(DEFAULT_BODY_LIMIT + 2048), version: 'v1' })
      const r2 = await host.call({
        method: 'PUT',
        url: `${API_BASE}/accounts/${ACC_ID}/instructions/AGENTS.md`,
        headers: TRUSTED_JSON,
        body: mediumInstruction,
      })
      assert.equal(r2.res.status, 200)

      // >210 KiB rejected on instruction save and account save
      const hugeInstruction = JSON.stringify({ text: 'a'.repeat(LARGE_BODY_LIMIT + 100), version: 'v1' })
      const r3 = await host.call({
        method: 'PUT',
        url: `${API_BASE}/accounts/${ACC_ID}/instructions/SOUL.md`,
        headers: TRUSTED_JSON,
        body: hugeInstruction,
      })
      assert.equal(r3.res.status, 400)
      assert.deepEqual(r3.res.json(), { error: 'invalid_instruction' })

      const hugeAccount = JSON.stringify({ revision: 'r1', account: { label: 'b'.repeat(LARGE_BODY_LIMIT + 100) } })
      const r4 = await host.call({
        method: 'PUT',
        url: `${API_BASE}/accounts/${ACC_ID}`,
        headers: TRUSTED_JSON,
        body: hugeAccount,
      })
      assert.equal(r4.res.status, 400)
      assert.deepEqual(r4.res.json(), { error: 'invalid_account' })
    } finally {
      dispose()
    }
  })

  it('redacts secrets on JSON responses but returns workspace instructions verbatim', async () => {
    const host = createHostCtx({ admit: () => ({ peer: OWNER_PEER }) })
    const dispose = registerWeb(host.ctx, createMockApp(), { assetLoader: () => TEST_ASSETS })
    try {
      const exp = await host.call({
        method: 'GET',
        url: `${API_BASE}/config/export`,
        headers: TRUSTED_GET,
      })
      assert.equal(exp.res.status, 200)
      assert.ok(!exp.res.text.includes(FAKE_BF_TOKEN))
      assert.ok(!exp.res.text.includes(FAKE_APP_TOKEN))
      assert.equal(exp.res.json().botToken, '[REDACTED]')

      const verify = await host.call({
        method: 'POST',
        url: `${API_BASE}/accounts/verify`,
        headers: TRUSTED_JSON,
        body: { token: FAKE_BF_TOKEN },
      })
      assert.equal(verify.res.status, 200)
      assert.ok(!verify.res.text.includes(FAKE_BF_TOKEN))

      const doc = await host.call({
        method: 'POST',
        url: `${API_BASE}/accounts/${ACC_ID}/doctor`,
        headers: TRUSTED_JSON,
        body: {},
      })
      assert.equal(doc.res.status, 200)
      assert.ok(!doc.res.text.includes(FAKE_BF_TOKEN))

      // Workspace instructions returned verbatim to authenticated owner
      const inst = await host.call({
        method: 'GET',
        url: `${API_BASE}/accounts/${ACC_ID}/instructions`,
        headers: TRUSTED_GET,
      })
      assert.equal(inst.res.status, 200)
      assert.ok(inst.res.json().files['AGENTS.md'].text.includes(FAKE_BF_TOKEN))
      assert.ok(inst.res.json().files['SOUL.md'].text.includes(FAKE_APP_TOKEN))
    } finally {
      dispose()
    }
  })
})

describe('v3 API gateway caching, assets & SSE', () => {
  it('cancels directory refresh on socket close and detaches the listener', async () => {
    const host = createHostCtx({ admit: () => ({ peer: OWNER_PEER }) })
    const app = createMockApp()
    const pending = Promise.withResolvers()
    const started = Promise.withResolvers()
    app.listChannels = (_id, opts) => { started.resolve(opts); return pending.promise }
    const dispose = registerWeb(host.ctx, app, { assetLoader: () => TEST_ASSETS })
    try {
      const req = makeReq({ url: `${API_BASE}/accounts/${ACC_ID}/channels?refresh=1`, headers: TRUSTED_GET })
      const res = makeRes()
      const result = host.registered.handler(req, res)
      const opts = await started.promise
      res.destroyed = true
      res.emit('close')
      pending.resolve({ channels: [] })
      await result
      assert.equal(opts.signal?.aborted, true)
      assert.equal(res.listenerCount('close'), 0)
      assert.equal(res.text, '')
    } finally {
      dispose()
    }
  })

  it('supports ETag/304 and Cache-Control: no-store on overview, studio.js, and studio.css', async () => {
    const host = createHostCtx({ admit: () => ({ peer: OWNER_PEER }) })
    const dispose = registerWeb(host.ctx, createMockApp(), { assetLoader: () => TEST_ASSETS })
    try {
      const ov = await host.call({ method: 'GET', url: API_BASE, headers: TRUSTED_GET })
      assert.equal(ov.res.status, 200)
      assert.equal(ov.res.getHeader('Cache-Control'), 'no-store')
      const ovEtag = ov.res.getHeader('ETag')
      assert.match(ovEtag, /^"[a-f0-9]{16}-3-[a-f0-9]{32}"$/)
      assert.equal(ov.res.json().uiVersion, ovEtag.slice(1, 17))

      const ov304 = await host.call({
        method: 'GET',
        url: API_BASE,
        headers: { ...TRUSTED_GET, 'if-none-match': ovEtag },
      })
      assert.equal(ov304.res.status, 304)
      assert.equal(ov304.res.getHeader('Cache-Control'), 'no-store')
      assert.equal(ov304.res.getHeader('ETag'), ovEtag)

      const js = await host.call({ method: 'GET', url: `${API_BASE}/studio.js` })
      assert.equal(js.res.status, 200)
      assert.equal(js.res.getHeader('Content-Type'), 'application/javascript; charset=utf-8')
      assert.equal(js.res.getHeader('X-Content-Type-Options'), 'nosniff')
      assert.equal(js.res.getHeader('Cache-Control'), 'no-store')
      assert.equal(js.res.text, TEST_ASSETS.js)

      const js304 = await host.call({
        method: 'GET',
        url: `${API_BASE}/studio.js`,
        headers: { 'if-none-match': `W/${js.res.getHeader('ETag')}` },
      })
      assert.equal(js304.res.status, 304)
      assert.equal(js304.res.getHeader('Cache-Control'), 'no-store')

      const css = await host.call({ method: 'GET', url: `${API_BASE}/studio.css` })
      assert.equal(css.res.status, 200)
      assert.equal(css.res.getHeader('Content-Type'), 'text/css; charset=utf-8')
      assert.equal(css.res.getHeader('X-Content-Type-Options'), 'nosniff')
      assert.equal(css.res.getHeader('Cache-Control'), 'no-store')
      assert.equal(css.res.text, TEST_ASSETS.css)

      const css304 = await host.call({
        method: 'GET',
        url: `${API_BASE}/studio.css`,
        headers: { 'if-none-match': `"other", ${css.res.getHeader('ETag')}` },
      })
      assert.equal(css304.res.status, 304)
      assert.equal(css304.res.getHeader('Cache-Control'), 'no-store')
    } finally {
      dispose()
    }
  })

  it('streams redacted Delta SSE events with heartbeat and cleans up on close/dispose', async () => {
    const bus = new SseBus({ heartbeatMs: 25 })
    const req = makeReq({ method: 'GET', url: `${API_BASE}/events` })
    const res = makeRes()
    const detach = bus.attach(req, res, 7)

    assert.equal(bus.clientCount, 1)
    assert.equal(res.status, 200)
    assert.equal(res.getHeader('Content-Type'), 'text/event-stream; charset=utf-8')
    assert.equal(res.getHeader('Cache-Control'), 'no-store')
    assert.equal(res.getHeader('X-Accel-Buffering'), 'no')
    assert.match(res.text, /id: 1\nevent: ready\ndata: \{"type":"ready","version":7,"ts":\d+\}\n\n/)

    bus.publish({
      type: 'account.status',
      version: 8,
      accountId: ACC_ID,
      status: 'reconnecting',
      connectionIssue: `bad token ${FAKE_BF_TOKEN}`,
      ts: 123,
    })
    assert.match(res.text, /id: 2\nevent: account\.status\ndata: /)
    assert.ok(!res.text.includes(FAKE_BF_TOKEN), 'SSE frame must redact tokens')
    assert.ok(res.text.includes('[REDACTED]'))

    await new Promise((resolve) => setTimeout(resolve, 65))
    assert.ok(res.text.includes(': ping\n\n'), 'heartbeat ping expected')

    detach()
    assert.equal(bus.clientCount, 0)
    bus.close()

    // End-to-end through registerWeb + subscribeEvents
    const host = createHostCtx({ admit: () => ({ peer: OWNER_PEER }) })
    const app = createMockApp()
    const dispose = registerWeb(host.ctx, app, { assetLoader: () => TEST_ASSETS })
    const sseReq = makeReq({ method: 'GET', url: `${API_BASE}/events` })
    const sseRes = makeRes()
    await host.registered.handler(sseReq, sseRes)
    app.emit({
      type: 'review.updated',
      version: 9,
      accountId: ACC_ID,
      reviewCount: 4,
      ts: 456,
    })
    assert.match(sseRes.text, /event: review\.updated/)
    assert.ok(sseRes.text.includes('"reviewCount":4'))
    dispose()
    assert.equal(sseRes.writableEnded, true)
    assert.equal(host.routeDisposed, true)
    assert.equal(host.scopeDisposed, true)
  })
})

describe('v3 API gateway complete route contract', () => {
  it('covers all api-client routes, proactive 3-shape PUT, override escalation guard, and removes legacy routes', async () => {
    const host = createHostCtx({ admit: () => ({ peer: OWNER_PEER }) })
    const app = createMockApp()
    const dispose = registerWeb(host.ctx, app, { assetLoader: () => TEST_ASSETS })
    try {
      const okJson = async (method, path, body) => {
        const { res } = await host.call({
          method,
          url: `${API_BASE}${path}`,
          headers: method === 'GET' ? TRUSTED_GET : TRUSTED_JSON,
          body,
        })
        assert.equal(res.status, 200, `${method} ${path} expected 200, got ${res.status}: ${res.text}`)
        assert.equal(res.getHeader('Cache-Control'), 'no-store')
        return res.json()
      }

      await okJson('GET', '/account-options')
      await okJson('PUT', '/server', { endpoint: 'https://octo.example.com/api', revision: 'rev-1' })
      await okJson('POST', '/accounts/verify', { token: FAKE_BF_TOKEN, accountId: ACC_ID })
      await okJson('POST', '/accounts', {
        revision: 'rev-1',
        account: { label: 'Bot', token: FAKE_BF_TOKEN, cwd: '/tmp/ws' },
      })
      await okJson('PUT', `/accounts/${ACC_ID}`, { revision: 'rev-1', account: { label: 'Renamed' } })
      await okJson('PUT', `/accounts/${ACC_ID}/state`, { enabled: false, revision: 'rev-1' })
      await okJson('PUT', `/accounts/${ACC_ID}/settings`, {
        revision: 'rev-1',
        settings: { channelPolicy: 'joined', maxConcurrentTurns: 4 },
      })
      await okJson('POST', `/accounts/${ACC_ID}/reconnect`, { revision: 'rev-1' })
      await okJson('POST', `/accounts/${ACC_ID}/remove`, { revision: 'rev-1' })
      await okJson('POST', `/accounts/${ACC_ID}/diagnose`, {})
      await okJson('POST', `/accounts/${ACC_ID}/commands`, { action: 'publish', revision: 'rev-1' })
      await okJson('GET', `/accounts/${ACC_ID}/instructions`)
      await okJson('PUT', `/accounts/${ACC_ID}/instructions/AGENTS.md`, { text: '# Rules', version: 'v1' })
      await okJson('PUT', `/accounts/${ACC_ID}/instructions/SOUL.md`, { text: '# Soul', version: 'v2' })
      await okJson('GET', `/accounts/${ACC_ID}/overrides`)
      await okJson('PUT', `/accounts/${ACC_ID}/overrides`, { channelId: 'g1', override: { model: 'deepseek-chat' } })
      await okJson('GET', `/accounts/${ACC_ID}/channels?refresh=1`)
      const { signal } = app.calls.at(-1)[2]
      assert.ok(signal instanceof AbortSignal)
      assert.equal(signal.aborted, false)
      assert.deepEqual(app.calls.at(-1), ['listChannels', ACC_ID, { refresh: true, signal }])

      // Proactive routes: all 3 mutation shapes
      const routePayload = {
        channel_type: 1,
        channel_id: 'user_1',
        label: 'Owner DM',
        enabled: true,
        rateLimit: { max: 5, windowMs: 60_000 },
      }
      await okJson('GET', `/accounts/${ACC_ID}/proactive-routes`)
      await okJson('PUT', `/accounts/${ACC_ID}/proactive-routes`, routePayload)
      assert.equal(app.calls.at(-1)[2].channel_id, 'user_1')
      await okJson('PUT', `/accounts/${ACC_ID}/proactive-routes`, { route: routePayload })
      assert.equal(app.calls.at(-1)[2].route.channel_id, 'user_1')
      await okJson('PUT', `/accounts/${ACC_ID}/proactive-routes`, { remove: true, routeId: 'dm:user_1' })
      assert.deepEqual(app.calls.at(-1)[2], { remove: true, routeId: 'dm:user_1' })

      await okJson('POST', `/accounts/${ACC_ID}/proactive-push`, {
        channel_type: 1,
        channel_id: 'user_1',
        idempotencyKey: 'idem-1',
        text: 'hello',
      })
      await okJson('GET', `/accounts/${ACC_ID}/telemetry`)
      await okJson('POST', `/accounts/${ACC_ID}/doctor`, {})
      await okJson('GET', `/accounts/${ACC_ID}/reviews`)
      await okJson('POST', `/accounts/${ACC_ID}/reviews/42`, { action: 'requeue' })
      await okJson('GET', '/eco/cli-status?refresh=1')
      assert.deepEqual(app.calls.at(-1), ['ecoCliStatus', { refresh: true }])
      await okJson('GET', '/eco/check-update')
      await okJson('POST', '/eco/install', {})
      await okJson('POST', '/eco/apply-workspace', { accountIds: [ACC_ID] })
      const snippet = await okJson('POST', '/eco/skill-snippet', { kind: 'agents', includeDomains: ['docs'] })
      assert.equal(snippet.kind, 'agents')
      await okJson('GET', '/config/export')
      await okJson('POST', '/config/import', { version: 3 })
      await okJson('POST', '/upgrade-check', { accountId: ACC_ID, backup: true })

      // Override privilege escalation rejected with 403
      for (const badKey of ['permission', 'hostPermissions', 'toolScope', 'allowedUids', 'senderPolicy', 'channelPolicy']) {
        const { res } = await host.call({
          method: 'PUT',
          url: `${API_BASE}/accounts/${ACC_ID}/overrides`,
          headers: TRUSTED_JSON,
          body: { channelId: 'g1', override: { [badKey]: 'admin' } },
        })
        assert.equal(res.status, 403, `expected 403 for override key ${badKey}`)
        assert.deepEqual(res.json(), { error: 'channel_override_privilege_escalation' })
      }

      // Invalid review seq / action
      const badSeq = await host.call({
        method: 'POST',
        url: `${API_BASE}/accounts/${ACC_ID}/reviews/0`,
        headers: TRUSTED_JSON,
        body: { action: 'dismiss' },
      })
      assert.equal(badSeq.res.status, 400)
      assert.deepEqual(badSeq.res.json(), { error: 'invalid_review_seq' })

      const badInstFile = await host.call({
        method: 'PUT',
        url: `${API_BASE}/accounts/${ACC_ID}/instructions/SECRET.md`,
        headers: TRUSTED_JSON,
        body: { text: 'x', version: 'v1' },
      })
      assert.equal(badInstFile.res.status, 404)

      // Removed legacy /assistants and /webhooks routes MUST return 404
      for (const [method, path] of [
        ['GET', '/assistants'],
        ['GET', '/assistants/legacy'],
        ['POST', '/assistants'],
        ['PUT', '/assistants/legacy'],
        ['GET', '/assistants/legacy/instructions'],
        ['PUT', '/assistants/legacy/instructions/AGENTS.md'],
        ['GET', '/webhooks'],
        ['POST', `/accounts/${ACC_ID}/webhooks`],
      ]) {
        const { res } = await host.call({
          method,
          url: `${API_BASE}${path}`,
          headers: method === 'GET' ? TRUSTED_GET : TRUSTED_JSON,
          body: method === 'GET' ? undefined : {},
        })
        assert.equal(res.status, 404, `removed route ${method} ${path} must return 404`)
        assert.equal(res.getHeader('Cache-Control'), 'no-store')
      }
    } finally {
      dispose()
    }
  })

  it('degrades cleanly with 503 when optional controller methods are missing and maps FS errors to 500', async () => {
    const host = createHostCtx({ admit: () => ({ peer: OWNER_PEER }) })
    const minimalApp = {
      overview: () => makeOverview(),
      options: () => ({ models: [], agentPresets: [], workspaces: [], policies: [] }),
      saveServer: () => {
        const err = new Error('permission denied')
        err.code = 'EACCES'
        throw err
      },
      verify: () => ({ ok: true }),
      save: () => ({ ok: true }),
      setEnabled: () => ({ ok: true }),
      saveRules: () => ({ ok: true }),
      reconnect: () => ({ ok: true }),
      remove: () => ({ ok: true }),
      diagnose: () => ({ ok: true }),
      updateBotCommands: () => ({ ok: true }),
    }
    const dispose = registerWeb(host.ctx, minimalApp, { assetLoader: () => null })
    try {
      const checks = [
        ['GET', `/accounts/${ACC_ID}/telemetry`, 'telemetry_unavailable'],
        ['POST', `/accounts/${ACC_ID}/doctor`, 'doctor_unavailable'],
        ['GET', `/accounts/${ACC_ID}/reviews`, 'reviews_unavailable'],
        ['GET', '/eco/cli-status', 'eco_unavailable'],
        ['POST', '/upgrade-check', 'upgrade_check_unavailable'],
      ]
      for (const [method, path, expectedError] of checks) {
        const { res } = await host.call({
          method,
          url: `${API_BASE}${path}`,
          headers: method === 'GET' ? TRUSTED_GET : TRUSTED_JSON,
          body: method === 'GET' ? undefined : {},
        })
        assert.equal(res.status, 503)
        assert.deepEqual(res.json(), { error: expectedError })
        assert.equal(res.getHeader('Cache-Control'), 'no-store')
      }

      const missingAsset = await host.call({ method: 'GET', url: `${API_BASE}/studio.js` })
      assert.equal(missingAsset.res.status, 404)
      assert.equal(missingAsset.res.getHeader('Cache-Control'), 'no-store')

      const fsErr = await host.call({
        method: 'PUT',
        url: `${API_BASE}/server`,
        headers: TRUSTED_JSON,
        body: { endpoint: 'https://octo.example.com/api', revision: 'rev-1' },
      })
      assert.equal(fsErr.res.status, 500)
      assert.deepEqual(fsErr.res.json(), { error: 'settings_not_saved' })
    } finally {
      dispose()
    }
  })
})
