import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { compareSemver, checkOctoCliUpdate } from '../src/eco-cli.js'
import { runDoctor } from '../src/doctor.js'
import { registerWeb } from '../src/web.js'
import { Accounts } from '../src/accounts.js'
import { createStudioView } from '../src/studio-view.js'
import { OFFICIAL_OCTO_API } from '../src/config.js'

const ROOT = '/api/dsh-channel-octo'
const TRUSTED = { 'x-dsh-octo-client': '1' }

function makeHarness(accounts = {}, { rejection } = {}) {
  let handler
  const ctx = {
    webServer: { register(spec) { handler = spec.handler; return () => {} } },
    get(name) {
      if (name === 'connection') return { requestRejection: () => rejection }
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

test('compareSemver and checkOctoCliUpdate detect newer releases accurately', async () => {
  assert.equal(compareSemver('0.20.0', '0.19.5'), 1)
  assert.equal(compareSemver('0.19.5', '0.19.5'), 0)
  assert.equal(compareSemver('0.19.4', '0.19.5'), -1)
  assert.equal(compareSemver('1.0.0', null), 1)

  const makeFetch = tag => async () => new Response(JSON.stringify({
    tag_name: tag,
    html_url: `https://github.com/Mininglamp-OSS/octo-cli/releases/tag/${tag}`,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })

  const newer = await checkOctoCliUpdate({ currentVersion: '0.19.5', fetchImpl: makeFetch('v0.20.0') })
  assert.equal(newer.updateAvailable, true)
  assert.equal(newer.latestVersion, '0.20.0')
  assert.equal(newer.currentVersion, '0.19.5')

  const same = await checkOctoCliUpdate({ currentVersion: '0.20.0', fetchImpl: makeFetch('v0.20.0') })
  assert.equal(same.updateAvailable, false)

  const missing = await checkOctoCliUpdate({ currentVersion: null, fetchImpl: makeFetch('v0.19.5') })
  assert.equal(missing.updateAvailable, true)
})

test('web.js serves studio-view.js and secures eco/check-update and batch apply-workspace', async () => {
  const secretToken = 'bf_SUPER_SECRET_UPDATE_CHECK_123'
  let capturedRefresh = null
  let capturedApply = null
  const invoke = makeHarness({
    ecoCliStatus: async opts => {
      capturedRefresh = opts?.refresh ?? false
      return { available: true, version: '0.19.5', domains: [] }
    },
    checkEcoCliUpdate: async () => ({
      currentVersion: '0.19.5',
      latestVersion: '0.20.0',
      updateAvailable: true,
      note: secretToken,
    }),
    applyEcoToAccountWorkspace: async ids => {
      capturedApply = ids
      return { ok: true, results: Array.isArray(ids) ? ids.map(id => ({ accountId: id, file: 'AGENTS.md', updated: true })) : [] }
    },
  })

  const overview = await invoke({ method: 'GET', url: ROOT })
  const version = overview.data.accountUiVersion
  const studio = await invoke({ method: 'GET', url: `${ROOT}/studio-view.js?v=${version}` })
  assert.equal(studio.status, 200)
  assert.match(studio.headers['Content-Type'], /^application\/javascript/)
  assert.equal(studio.headers['Cache-Control'], 'no-store')
  assert.equal(studio.headers['X-Content-Type-Options'], 'nosniff')
  assert.ok(studio.data.includes(`./ui-kit.js?v=${version}`))

  const deny = await invoke({ method: 'GET', url: `${ROOT}/eco/check-update` })
  assert.equal(deny.status, 403)
  assert.equal(deny.headers['Cache-Control'], 'no-store')

  const unauth = makeHarness({}, { rejection: 401 })
  const deny401 = await unauth({ method: 'GET', url: `${ROOT}/eco/check-update`, headers: TRUSTED })
  assert.equal(deny401.status, 401)

  const okUpdate = await invoke({ method: 'GET', url: `${ROOT}/eco/check-update`, headers: TRUSTED })
  assert.equal(okUpdate.status, 200)
  assert.equal(okUpdate.headers['Cache-Control'], 'no-store')
  assert.equal(okUpdate.data.updateAvailable, true)
  assert.equal(okUpdate.data.latestVersion, '0.20.0')
  assert.ok(!okUpdate.raw.includes(secretToken))

  await invoke({ method: 'GET', url: `${ROOT}/eco/cli-status?refresh=1`, headers: TRUSTED })
  assert.equal(capturedRefresh, true)

  const batch = await invoke({
    method: 'POST',
    url: `${ROOT}/eco/apply-workspace`,
    headers: TRUSTED,
    body: { accountIds: ['a1', 'a2'] },
  })
  assert.equal(batch.status, 200)
  assert.deepEqual(capturedApply, ['a1', 'a2'])
  assert.equal(batch.data.results.length, 2)
})

test('runDoctor preserves 7 checks by default and adds 8th eco_cli check when supplied', () => {
  const dir = mkdtempSync(join(tmpdir(), 'octo-doc-eco-'))
  try {
    const base = {
      config: { apiBase: OFFICIAL_OCTO_API, botUid: 'bot_1', spaceId: 'sp_1', cwd: dir, transport: 'websocket', mentionPolicy: 'octo' },
      transport: { mode: 'websocket', connected: true, reconnects: 0 },
      cards: { profile: 'compact', wafBlockedCount: 0, degraded: false },
      dshModel: { ready: true, provider: 'deepseek', model: 'deepseek-chat' },
    }
    const r7 = runDoctor(base)
    assert.equal(r7.checks.length, 7)

    const r8Ok = runDoctor({ ...base, ecoCli: { available: true, version: '0.19.5', managed: true } })
    assert.equal(r8Ok.checks.length, 8)
    assert.equal(r8Ok.checks.find(c => c.id === 'eco_cli').status, 'green')

    const r8Missing = runDoctor({ ...base, ecoCli: { available: false } })
    assert.equal(r8Missing.checks.length, 8)
    assert.equal(r8Missing.checks.find(c => c.id === 'eco_cli').status, 'yellow')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Accounts.ecoCliStatus caches for 60s and invalidates on refresh', () => {
  const ctx = { logger: () => ({ info() {}, warn() {}, error() {} }), get: () => undefined }
  const accounts = new Accounts(ctx, {})
  const first = accounts.ecoCliStatus()
  const second = accounts.ecoCliStatus()
  assert.equal(first, second)
  const refreshed = accounts.ecoCliStatus({ refresh: true })
  assert.notEqual(refreshed, first)
})

test('createStudioView renders plain Chinese studio overview with 5 navigation tabs', () => {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) })
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: h,
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useRef: v => ({ current: v }),
  }
  const StudioView = createStudioView(React, { Button: 'button', Input: 'input' }, {
    request: async () => ({ available: false, domains: [] }),
  })
  const tree = StudioView({
    lang: 'zh',
    data: {
      accounts: [{ id: 'legacy', label: 'Demo Bot', enabled: true, status: 'online', metrics: { turnsTotal: 12, activeTurns: 1, reviewCount: 0, avgTtftMs: 420 } }],
    },
    request: async () => ({ available: false, domains: [] }),
  })
  const text = JSON.stringify(tree)
  assert.match(text, /Octo 工作台/)
  assert.match(text, /总览与上手/)
  assert.match(text, /机器人与规则/)
  assert.match(text, /主动推送/)
  assert.match(text, /生态工具箱/)
  assert.match(text, /健康与运维/)
  assert.match(text, /420ms/)
})

test('client.js registers first-class sidebar.panellist, trailing badge, and main studio slot', () => {
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.match(source, /ctx\.slots\.inject\('main'/)
  assert.match(source, /ctx\.slots\.inject\('sidebar\.panellist'/)
  assert.match(source, /ctx\.slots\.inject\('sidebar\.panellist\.trailing'/)
  assert.match(source, /studio-view\.js/)
})
