import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { registerWeb } from '../src/web.js'
import { createDoctorView } from '../src/doctor-view.js'
import { createReviewView } from '../src/review-view.js'
import { createEcoView } from '../src/eco-view.js'
import { accountFields } from '../src/account-editor.js'

const ROOT = '/api/dsh-channel-octo'

function makeHarness(accounts = {}, { rejection } = {}) {
  let handler
  const ctx = {
    webServer: { register(spec) { handler = spec.handler; return () => {} } },
    get(name) {
      if (name === 'connection') {
        return { requestRejection: () => rejection }
      }
      return undefined
    },
  }
  registerWeb(ctx, { overview: () => ({}), ...accounts })

  return async function invoke({ method = 'GET', url = ROOT, headers = {}, body } = {}) {
    const raw = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : Buffer.alloc(0)
    const req = Readable.from(raw.length ? [raw] : [])
    req.method = method
    req.url = url
    req.headers = {
      ...(method === 'POST' || method === 'PUT' ? { 'content-type': 'application/json' } : {}),
      ...headers,
    }
    let status = 0
    let resHeaders = {}
    let text = ''
    const res = {
      writableEnded: false,
      destroyed: false,
      writeHead(code, h = {}) { status = code; resHeaders = h },
      end(chunk = '') { text += String(chunk); this.writableEnded = true },
      once() {},
      off() {},
    }
    await handler(req, res)
    let data = text
    if ((resHeaders['Content-Type'] || '').includes('application/json')) {
      try { data = JSON.parse(text) } catch {}
    }
    return { status, headers: resHeaders, data, raw: text }
  }
}

function makeReactMock() {
  const slots = []
  const effects = []
  let index = 0
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({
      type,
      props: props || {},
      children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true),
    }),
    useState(initial) {
      const key = index++
      if (!(key in slots)) slots[key] = typeof initial === 'function' ? initial() : initial
      return [slots[key], next => {
        slots[key] = typeof next === 'function' ? next(slots[key]) : next
      }]
    },
    useRef(current) {
      const key = index++
      return (slots[key] ??= { current })
    },
    useEffect(fn) {
      effects.push(fn)
    },
  }
  const collect = node => {
    if (!node || typeof node !== 'object') return []
    const self = [node]
    if (Array.isArray(node.children)) {
      for (const child of node.children) self.push(...collect(child))
    }
    return self
  }
  return {
    React,
    reset() { index = 0 },
    clearAll() { slots.length = 0; effects.length = 0; index = 0 },
    async flushEffects() {
      for (const fn of effects.splice(0)) fn()
      await new Promise(resolve => setImmediate(resolve))
    },
    collect,
    slots,
  }
}

const TRUSTED = { 'x-dsh-octo-client': '1' }

test('modules map serves doctor-view.js, review-view.js, eco-view.js with nosniff and no-store', async () => {
  const invoke = makeHarness()
  const overview = await invoke({ method: 'GET', url: ROOT })
  assert.equal(overview.status, 200)
  const version = overview.data.accountUiVersion
  assert.match(version, /^[a-f0-9]{16}$/)

  for (const name of ['doctor-view.js', 'review-view.js', 'eco-view.js']) {
    const res = await invoke({ method: 'GET', url: `${ROOT}/${name}?v=${version}` })
    assert.equal(res.status, 200, name)
    assert.match(res.headers['Content-Type'], /^application\/javascript/, name)
    assert.equal(res.headers['Cache-Control'], 'no-store', name)
    assert.equal(res.headers['X-Content-Type-Options'], 'nosniff', name)
  }

  const accountView = await invoke({ method: 'GET', url: `${ROOT}/account-view.js?v=${version}` })
  assert.equal(accountView.status, 200)
  for (const dep of ['account-editor.js', 'webhook-view.js', 'doctor-view.js', 'review-view.js']) {
    assert.ok(accountView.data.includes(`'./${dep}?v=${version}'`), `expected versioned import for ${dep}`)
  }
})

test('all new management routes enforce auth (requestRejection) and CSRF (trustedEditor)', async () => {
  const routes = [
    ['GET', `${ROOT}/eco/cli-status`],
    ['POST', `${ROOT}/eco/skill-snippet`, { kind: 'skill' }],
    ['POST', `${ROOT}/accounts/legacy/doctor`, {}],
    ['GET', `${ROOT}/accounts/legacy/reviews`],
    ['POST', `${ROOT}/accounts/legacy/reviews/42`, { action: 'archive' }],
    ['GET', `${ROOT}/config/export`],
    ['POST', `${ROOT}/config/import`, { config: {} }],
    ['POST', `${ROOT}/upgrade-check`, {}],
  ]

  const unauthed = makeHarness({}, { rejection: 401 })
  for (const [method, url, body] of routes) {
    const res = await unauthed({ method, url, headers: TRUSTED, body })
    assert.equal(res.status, 401, `${method} ${url} should reject unauthenticated`)
    assert.equal(res.headers['Cache-Control'], 'no-store')
  }

  const authed = makeHarness()
  for (const [method, url, body] of routes) {
    const noHeader = await authed({ method, url, body })
    assert.equal(noHeader.status, 403, `${method} ${url} should reject missing x-dsh-octo-client`)
    assert.equal(noHeader.headers['Cache-Control'], 'no-store')

    const crossSite = await authed({
      method,
      url,
      headers: { ...TRUSTED, 'sec-fetch-site': 'cross-site' },
      body,
    })
    assert.equal(crossSite.status, 403, `${method} ${url} should reject cross-site`)
    assert.equal(crossSite.headers['Cache-Control'], 'no-store')
  }
})

test('new management routes return no-store and redact leaked tokens', async () => {
  const secretToken = 'bf_FAKE_SECRET_TOKEN_987654321'
  const called = []
  const invoke = makeHarness({
    ecoCliStatus: async () => {
      called.push('ecoCliStatus')
      return { available: false, command: 'octo-cli', version: null, domains: [], note: secretToken }
    },
    ecoSkillSnippet: async (accountId, kind, opts) => {
      called.push(['ecoSkillSnippet', accountId, kind, opts])
      return { snippet: `# Skill\ntoken: ${secretToken}` }
    },
    doctor: async id => {
      called.push(['doctor', id])
      return { status: 'green', readOnly: true, checks: [], token: secretToken }
    },
    listReviews: async id => {
      called.push(['listReviews', id])
      return { reviews: [{ seq: 7, issue: 'delivery_not_confirmed', preview: secretToken, requeue_eligible: false }] }
    },
    disposeReview: async (id, seq, action) => {
      called.push(['disposeReview', id, seq, action])
      return { ok: true, seq, state: 'archived' }
    },
    exportConfig: async () => {
      called.push('exportConfig')
      return { version: 1, redacted: true, config: { botToken: secretToken, safe: 'ok' } }
    },
    importConfig: async input => {
      called.push(['importConfig', input])
      return { config: { safe: 'ok' }, ignoredSecretKeys: ['botToken'] }
    },
    upgradeCheck: async () => {
      called.push('upgradeCheck')
      return { idle: true, activeJobs: 0, token: secretToken }
    },
  })

  const checks = [
    await invoke({ method: 'GET', url: `${ROOT}/eco/cli-status`, headers: TRUSTED }),
    await invoke({ method: 'POST', url: `${ROOT}/eco/skill-snippet`, headers: TRUSTED, body: { accountId: 'legacy', kind: 'agents', includeDomains: ['docs'] } }),
    await invoke({ method: 'POST', url: `${ROOT}/accounts/legacy/doctor`, headers: TRUSTED, body: {} }),
    await invoke({ method: 'GET', url: `${ROOT}/accounts/legacy/reviews`, headers: TRUSTED }),
    await invoke({ method: 'POST', url: `${ROOT}/accounts/legacy/reviews/7`, headers: TRUSTED, body: { action: 'archive' } }),
    await invoke({ method: 'GET', url: `${ROOT}/config/export`, headers: TRUSTED }),
    await invoke({ method: 'POST', url: `${ROOT}/config/import`, headers: TRUSTED, body: { config: { safe: 'ok' } } }),
    await invoke({ method: 'POST', url: `${ROOT}/upgrade-check`, headers: TRUSTED, body: {} }),
  ]

  for (const res of checks) {
    assert.equal(res.status, 200)
    assert.equal(res.headers['Cache-Control'], 'no-store')
    assert.ok(!res.raw.includes(secretToken), `response leaked secret token: ${res.raw}`)
  }

  assert.deepEqual(called[1], ['ecoSkillSnippet', 'legacy', 'agents', { includeDomains: ['docs'] }])
  assert.deepEqual(called[4], ['disposeReview', 'legacy', 7, 'archive'])

  const badAction = await invoke({ method: 'POST', url: `${ROOT}/accounts/legacy/reviews/7`, headers: TRUSTED, body: { action: 'replay_all' } })
  assert.equal(badAction.status, 400)
  assert.equal(badAction.data.error, 'invalid_review_action')
})

test('eco routes fall back cleanly when accounts eco methods are absent', async () => {
  const invoke = makeHarness({})
  const statusRes = await invoke({ method: 'GET', url: `${ROOT}/eco/cli-status`, headers: TRUSTED })
  assert.equal(statusRes.status, 200)
  assert.equal(statusRes.headers['Cache-Control'], 'no-store')
  assert.equal(typeof statusRes.data.available, 'boolean')
  assert.equal(statusRes.data.domains.length, 7)

  const snippetRes = await invoke({
    method: 'POST',
    url: `${ROOT}/eco/skill-snippet`,
    headers: TRUSTED,
    body: { kind: 'skill', includeDomains: ['docs', 'mail'] },
  })
  assert.equal(snippetRes.status, 200)
  assert.equal(snippetRes.data.kind, 'skill')
  assert.match(snippetRes.data.snippet, /octo-docs/)
  assert.match(snippetRes.data.snippet, /octo-mail/)
})

test('doctor-view, review-view, and eco-view render cleanly and enforce safe actions', async () => {
  const m = makeReactMock()

  // DoctorView smoke test
  const DoctorView = createDoctorView(m.React, { Button: 'button' })
  m.clearAll()
  const doctorRoot = DoctorView({ accountId: 'legacy', accountLabel: 'Test Bot', lang: 'zh', perform: async () => ({
    status: 'yellow',
    summary: { green: 1, yellow: 1, red: 0, total: 2 },
    checkedAt: '2026-12-24T00:00:00.000Z',
    checks: [
      { id: 'bot_identity', title: 'Bot identity', status: 'green', detail: 'ok', hint: null },
      { id: 'card_waf_health', title: 'Card WAF', status: 'yellow', detail: '1 block', hint: 'check gateway' },
    ],
  }) })
  const openDoctorBtn = m.collect(doctorRoot).find(n => n.type === 'button')
  assert.ok(openDoctorBtn)
  assert.ok(openDoctorBtn.children.includes('诊断体检'))
  openDoctorBtn.props.onClick()
  m.reset()
  const doctorWithPanel = DoctorView({ accountId: 'legacy', accountLabel: 'Test Bot', lang: 'zh', perform: async () => ({
    status: 'yellow',
    summary: { green: 1, yellow: 1, red: 0, total: 2 },
    checks: [{ id: 'c1', title: 'Check 1', status: 'red', detail: 'bad', hint: 'fix it' }],
  }) })
  const doctorPanelNode = m.collect(doctorWithPanel).find(n => n.type?.name === 'Panel')
  assert.ok(doctorPanelNode)
  m.clearAll()
  doctorPanelNode.type(doctorPanelNode.props)
  m.slots[0].current = { open: true, showModal() {}, close() {} }
  await m.flushEffects()
  m.reset()
  const doctorRendered = doctorPanelNode.type(doctorPanelNode.props)
  const reportNode = m.collect(doctorRendered).find(n => n.type?.name === 'Report')
  assert.ok(reportNode)
  const reportRendered = reportNode.type(reportNode.props)
  assert.ok(m.collect(reportRendered).some(n => n.props?.['data-status'] === 'red'))
  assert.ok(m.collect(doctorRendered).some(n => n.type === 'button' && n.children.includes('重新体检')))

  // ReviewView smoke test: requeue disabled when ineligible, enabled when eligible
  const ReviewView = createReviewView(m.React, { Button: 'button' })
  m.clearAll()
  const reviewRoot = ReviewView({ accountId: 'legacy', accountLabel: 'Test Bot', lang: 'zh', load: async () => ({
    reviews: [
      { seq: 1, issue: 'delivery_not_confirmed', channel_id: 'c1', attempts: 1, received_ms: 1700000000000, requeue_eligible: false, disposition_reason: 'already_attempted', preview: 'hi' },
      { seq: 2, issue: 'interrupted_queued', channel_id: 'c2', attempts: 0, received_ms: 1700000001000, requeue_eligible: true, disposition_reason: 'explicitly_unexecuted', preview: 'yo' },
    ],
  }), dispose: async () => ({ ok: true }) })
  m.collect(reviewRoot).find(n => n.type === 'button').props.onClick()
  m.reset()
  const reviewWithPanel = ReviewView({ accountId: 'legacy', accountLabel: 'Test Bot', lang: 'zh', load: async () => ({
    reviews: [
      { seq: 1, issue: 'delivery_not_confirmed', channel_id: 'c1', attempts: 1, received_ms: 1700000000000, requeue_eligible: false, disposition_reason: 'already_attempted', preview: 'hi' },
      { seq: 2, issue: 'interrupted_queued', channel_id: 'c2', attempts: 0, received_ms: 1700000001000, requeue_eligible: true, disposition_reason: 'explicitly_unexecuted', preview: 'yo' },
    ],
  }), dispose: async () => ({ ok: true }) })
  const reviewPanelNode = m.collect(reviewWithPanel).find(n => n.type?.name === 'Panel')
  m.clearAll()
  reviewPanelNode.type(reviewPanelNode.props)
  m.slots[0].current = { open: true, showModal() {}, close() {} }
  await m.flushEffects()
  m.reset()
  const reviewRendered = reviewPanelNode.type(reviewPanelNode.props)
  const requeueBtns = m.collect(reviewRendered).filter(n => n.type === 'button' && n.children.includes('重新入队'))
  assert.equal(requeueBtns.length, 2)
  assert.equal(requeueBtns[0].props.disabled, true)
  assert.equal(requeueBtns[1].props.disabled, false)

  // EcoView smoke test
  const EcoView = createEcoView(m.React, { Button: 'button' })
  m.clearAll()
  const ecoProps = {
    lang: 'en',
    request: async url => {
      if (url === '/eco/cli-status') {
        return { available: true, command: 'octo-cli', version: '1.2.3', domains: [{ id: 'docs', name: 'Docs', skill: 'octo-docs', capabilities: ['read'], sideEffectNote: 'safe' }] }
      }
      return { kind: 'skill', snippet: '# Octo Ecosystem' }
    },
  }
  EcoView(ecoProps)
  await m.flushEffects()
  m.reset()
  const ecoRendered = EcoView(ecoProps)
  assert.ok(m.collect(ecoRendered).some(n => n.children.includes('Octo CLI ecosystem workbench')))
  assert.ok(m.collect(ecoRendered).some(n => n.children.includes('Docs (octo-docs)')))

  // accountFields includes autoTranscribeVoice defaulting to false
  assert.equal(accountFields({}).autoTranscribeVoice, false)
  assert.equal(accountFields({ autoTranscribeVoice: true }).autoTranscribeVoice, true)
})

test('registerWeb supports DSH 0.3.x connection.admit and handler peer fallback (fail-closed)', async () => {
  const invoke = async (ctx, url, headers = {}, peer = undefined) => {
    let handler
    const fullCtx = {
      ...ctx,
      webServer: {
        protocol: 'http:',
        register(entry) { handler = entry.handler; return () => {} },
      },
    }
    registerWeb(fullCtx, {
      overview: () => ({ accounts: [] }),
      reconcileSessions: async () => {},
      refreshNavigation: () => {},
    })
    let status, responseHeaders, payload = ''
    const req = { method: 'GET', url, headers: { host: '127.0.0.1:3080', ...headers }, socket: {} }
    const res = {
      writeHead(code, hdrs) { status = code; responseHeaders = hdrs },
      end(chunk) { if (chunk) payload += String(chunk) },
    }
    await handler(req, res, peer)
    return { status, headers: responseHeaders, text: payload }
  }

  // connection.admit returning owner peer allows overview & view module
  const admitOwner = { get: name => name === 'connection' ? { admit: () => ({ peer: { principal: { kind: 'owner' } } }) } : undefined }
  const okOverview = await invoke(admitOwner, '/api/dsh-channel-octo')
  assert.equal(okOverview.status, 200)
  assert.equal(okOverview.headers['Cache-Control'], 'no-store')
  const okView = await invoke(admitOwner, '/api/dsh-channel-octo/account-view.js')
  assert.equal(okView.status, 200)
  assert.match(okView.headers['Content-Type'], /application\/javascript/)

  // connection.admit rejections and non-owner peer
  const admit401 = { get: name => name === 'connection' ? { admit: () => ({ rejection: 401 }) } : undefined }
  assert.deepEqual(JSON.parse((await invoke(admit401, '/api/dsh-channel-octo')).text), { error: 'authentication_required' })
  assert.equal((await invoke(admit401, '/api/dsh-channel-octo')).status, 401)

  const admit403 = { get: name => name === 'connection' ? { admit: () => ({ rejection: 403 }) } : undefined }
  const denied403 = await invoke(admit403, '/api/dsh-channel-octo')
  assert.equal(denied403.status, 403)
  assert.deepEqual(JSON.parse(denied403.text), { error: 'forbidden' })

  const admitGuest = { get: name => name === 'connection' ? { admit: () => ({ peer: { principal: { kind: 'guest' } } }) } : undefined }
  const deniedGuest = await invoke(admitGuest, '/api/dsh-channel-octo')
  assert.equal(deniedGuest.status, 403)
  assert.deepEqual(JSON.parse(deniedGuest.text), { error: 'forbidden' })

  // peer fallback when connection service has no auth method
  const noConn = { get: () => undefined }
  assert.equal((await invoke(noConn, '/api/dsh-channel-octo', {}, { principal: { kind: 'owner' } })).status, 200)
  assert.equal((await invoke(noConn, '/api/dsh-channel-octo', {}, { principal: { kind: 'guest' } })).status, 403)

  // fail closed when neither connection auth method nor peer exists
  const unavail = await invoke(noConn, '/api/dsh-channel-octo')
  assert.equal(unavail.status, 503)
  assert.deepEqual(JSON.parse(unavail.text), { error: 'auth_unavailable' })
})

test('registerWeb injects connection.authentication scope for DSH 0.3.x admit() and handles aborted peer', async () => {
  let handler, injectedDeps, scopeDisposed = false
  const injectedCtx = {
    get: name => name === 'connection'
      ? { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
      : undefined,
  }
  const baseCtx = {
    inject(deps, cb) {
      injectedDeps = deps
      const cleanup = cb(injectedCtx)
      return { dispose() { scopeDisposed = true; cleanup?.() } }
    },
    get: name => name === 'connection'
      ? { admit() { throw new Error('cannot get property "connection.authentication" without inject') } }
      : undefined,
    webServer: {
      protocol: 'http:',
      register(entry) { handler = entry.handler; return () => {} },
    },
  }
  const dispose = registerWeb(baseCtx, {
    overview: () => ({ accounts: [] }),
    reconcileSessions: async () => {},
    refreshNavigation: () => {},
  })
  assert.deepEqual(injectedDeps, ['connection', 'connection.authentication'])

  const call = async (url, peer) => {
    let status, payload = ''
    await handler(
      { method: 'GET', url, headers: { host: '127.0.0.1:3080' }, socket: {} },
      { writeHead(code) { status = code }, end(chunk) { if (chunk) payload += String(chunk) } },
      peer,
    )
    return { status, text: payload }
  }
  assert.equal((await call('/api/dsh-channel-octo')).status, 200)
  assert.equal((await call('/api/dsh-channel-octo/account-view.js')).status, 200)

  // Dispose tears down the injected scope, and baseCtx throwing admit() falls back to peer
  dispose()
  assert.equal(scopeDisposed, true)
  const aborted = new AbortController()
  aborted.abort()
  assert.equal((await call('/api/dsh-channel-octo', { principal: { kind: 'owner' }, signal: aborted.signal })).status, 401)
  assert.equal((await call('/api/dsh-channel-octo', { principal: { kind: 'owner' }, signal: new AbortController().signal })).status, 200)
})
