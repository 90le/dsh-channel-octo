import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { BotSupervisor, CLOSE_DEADLINE_MS, registerWeb } from '../dist/server/index.js'

const tempDirs = []
const servers = []

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-octo-sec-'))
  tempDirs.push(dir)
  return dir
}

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
      // Ignore Windows cleanup timing.
    }
  }
})

function makeMemoryVault() {
  const map = new Map()
  return {
    set: async (k, v) => { map.set(k, v) },
    resolve: async (k) => map.get(k),
    unset: async (k) => { map.delete(k) },
  }
}

function makeCtx(vault) {
  const services = new Map([
    ['credentials', vault],
    ['connection', {
      admit: () => ({ peer: { principal: { kind: 'owner', id: 'owner_1' } } }),
    }],
  ])
  let route = null
  const webServer = {
    protocol: 'http:',
    register: (spec) => {
      route = spec
      return () => { if (route === spec) route = null }
    },
  }
  services.set('webServer', webServer)
  return {
    get: (k) => services.get(k),
    logger: () => ({ info() {}, warn() {}, error() {} }),
    on: () => () => {},
    inject: (_deps, cb) => {
      const dispose = cb({ get: (k) => services.get(k), logger: () => ({ info() {}, warn() {}, error() {} }), on: () => () => {} })
      return { dispose: typeof dispose === 'function' ? dispose : () => {} }
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    agentPresets: { defaultId: 'standard', mount: async () => {}, compositionInventory: async () => [] },
    sessions: { flush: async () => {} },
    tools: {},
    systemPrompt: {},
    webServer,
    getRoute: () => route,
  }
}

function makeOctoFetch({ userToken, appToken, getCardMode = () => 'ok' }) {
  let seq = 0
  return async (url, init = {}) => {
    const u = String(url)
    const headers = new Headers(init.headers)
    const auth = headers.get('authorization') ?? headers.get('x-bot-token') ?? ''
    if (u.endsWith('/v1/bot/register')) {
      return new Response(JSON.stringify({
        robot_id: 'app_sec_bot',
        im_token: 'im_tok_sec_1',
        ws_url: 'wss://im.deepminer.com.cn/ws',
        owner_uid: 'user_1',
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.endsWith('/v1/auth/verify-bot')) {
      return new Response(JSON.stringify({ bot_uid: 'bot_sec_user', space_id: 'space_sec_1', owner_uid: 'user_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.endsWith('/v1/bot/sendMessage')) {
      const bodyText = typeof init.body === 'string' ? init.body : ''
      const isCard = bodyText.includes('"type":17') || bodyText.includes('AdaptiveCard')
      const mode = getCardMode()
      if (isCard && mode === 'official403') {
        return new Response(JSON.stringify({
          status: 403,
          error: {
            code: 'err.server.bot_api.not_group_member',
            http_status: 403,
            message: 'not group member',
          },
        }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (isCard && mode === 'waf403') {
        return new Response('<html><title>403 Forbidden - WAF</title><body>Blocked</body></html>', {
          status: 403,
          headers: { 'content-type': 'text/html' },
        })
      }
      seq += 1
      return new Response(JSON.stringify({ message_id: String(800000000000000 + seq) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ status: 200, groups: [], messages: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
}

const BAD_FETCH_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540,
  548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679,
  6697, 10080,
])

async function startServer(handler) {
  for (let attempt = 0; attempt < 16; attempt++) {
    const srv = createServer((req, res) => { void handler(req, res) })
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const { port } = srv.address()
    if (!BAD_FETCH_PORTS.has(port)) {
      servers.push(srv)
      return `http://127.0.0.1:${port}`
    }
    await new Promise((resolve) => srv.close(() => resolve()))
  }
  throw new Error('could_not_bind_non_forbidden_port')
}

describe('v3 security invariants (dist/server/index.js + real SQLite + real HTTP)', () => {
  it('guarantees zero token leakage across overview, telemetry, doctor, reviews, export, logs, and SSE', async () => {
    const dataDir = makeTempDir()
    const vault = makeMemoryVault()
    const ctx = makeCtx(vault)
    const userToken = 'bf_never_leak_this_user_token_ABC123456'
    const appToken = 'app_never_leak_this_app_token_XYZ987654'
    const logs = []
    const ssePayloads = []

    const supervisor = new BotSupervisor({
      dataDir,
      ctx,
      credentials: vault,
      fetchImpl: makeOctoFetch({ userToken, appToken }),
      disableRealtime: true,
      log: (msg) => logs.push(String(msg)),
      createDshHost: () => ({
        capabilities: () => ({}),
        exists: async () => true,
        run: async (_s, _t, onCreated) => { await onCreated(); return `ok ${userToken}` },
      }),
    })
    const unsub = supervisor.subscribeEvents((ev) => ssePayloads.push(JSON.stringify(ev)))
    const disposeWeb = registerWeb(ctx, supervisor)
    const baseUrl = await startServer(ctx.getRoute().handler)
    const hdrs = { 'X-DSH-Octo-Client': '1', 'Content-Type': 'application/json' }

    const initOv = await (await fetch(`${baseUrl}/api/dsh-channel-octo`)).json()
    const createRes = await fetch(`${baseUrl}/api/dsh-channel-octo/accounts`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        revision: initOv.accountRevision,
        account: { label: 'Sec User Bot', token: userToken, cwd: dataDir },
      }),
    })
    const userId = (await createRes.json()).account.id

    const ov2 = await (await fetch(`${baseUrl}/api/dsh-channel-octo`)).json()
    const createAppRes = await fetch(`${baseUrl}/api/dsh-channel-octo/accounts`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        revision: ov2.accountRevision,
        account: { label: 'Sec App Bot', token: appToken, cwd: dataDir },
      }),
    })
    const appId = (await createAppRes.json()).account.id

    await supervisor.start()

    const surfaces = [
      await (await fetch(`${baseUrl}/api/dsh-channel-octo`)).text(),
      await (await fetch(`${baseUrl}/api/dsh-channel-octo/accounts/${userId}/telemetry`, { headers: { 'X-DSH-Octo-Client': '1' } })).text(),
      await (await fetch(`${baseUrl}/api/dsh-channel-octo/accounts/${userId}/doctor`, { method: 'POST', headers: hdrs, body: '{}' })).text(),
      await (await fetch(`${baseUrl}/api/dsh-channel-octo/accounts/${userId}/reviews`, { headers: { 'X-DSH-Octo-Client': '1' } })).text(),
      await (await fetch(`${baseUrl}/api/dsh-channel-octo/config/export`, { headers: { 'X-DSH-Octo-Client': '1' } })).text(),
      logs.join('\n'),
      ssePayloads.join('\n'),
    ]

    for (const [idx, text] of surfaces.entries()) {
      assert.equal(text.includes(userToken), false, `userToken leaked in surface #${idx}`)
      assert.equal(text.includes(appToken), false, `appToken leaked in surface #${idx}`)
    }

    // Also verify User Bot vs App Bot isolation!
    const appOv = await (await fetch(`${baseUrl}/api/dsh-channel-octo`)).json()
    const appCmdRes = await fetch(`${baseUrl}/api/dsh-channel-octo/accounts/${appId}/commands`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ action: 'publish', revision: appOv.accountRevision }),
    })
    assert.equal(appCmdRes.status, 400)
    assert.equal((await appCmdRes.json()).error, 'app_bot_operation_unavailable')

    const appChannels = await (await fetch(`${baseUrl}/api/dsh-channel-octo/accounts/${appId}/channels?refresh=1`, {
      headers: { 'X-DSH-Octo-Client': '1' },
    })).json()
    assert.equal(appChannels.botKind, 'app')
    assert.equal(appChannels.liveFetched, false)

    unsub()
    disposeWeb()
    await supervisor.stop(CLOSE_DEADLINE_MS)
  })

  it('enforces privilege-clamped overrides, WAF 403 vs official JSON 403 fail-closed, and strict review requeue refusal', async () => {
    const dataDir = makeTempDir()
    const vault = makeMemoryVault()
    const ctx = makeCtx(vault)
    const userToken = 'bf_sec_invariant_user_token_123456'
    const appToken = 'app_sec_invariant_app_token_654321'
    const groupId = 'd'.repeat(32)
    let cardMode = 'ok'

    const supervisor = new BotSupervisor({
      dataDir,
      ctx,
      credentials: vault,
      fetchImpl: makeOctoFetch({ userToken, appToken, getCardMode: () => cardMode }),
      disableRealtime: true,
      createDshHost: () => ({
        capabilities: () => ({}),
        exists: async () => true,
        run: async (_s, _t, onCreated) => { await onCreated(); return 'ok' },
      }),
    })
    const disposeWeb = registerWeb(ctx, supervisor)
    const baseUrl = await startServer(ctx.getRoute().handler)
    const hdrs = { 'X-DSH-Octo-Client': '1', 'Content-Type': 'application/json' }

    const initOv = await (await fetch(`${baseUrl}/api/dsh-channel-octo`)).json()
    const userId = (await (await fetch(`${baseUrl}/api/dsh-channel-octo/accounts`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        revision: initOv.accountRevision,
        account: { label: 'Clamp Bot', token: userToken, cwd: dataDir },
      }),
    })).json()).account.id
    await supervisor.start()

    // 1. Every privileged key MUST be rejected with 403 channel_override_privilege_escalation
    for (const [key, val] of [
      ['permission', 'full-access'],
      ['hostPermissions', ['fs']],
      ['toolScope', 'admitted'],
      ['allowedUids', ['evil']],
      ['senderPolicy', 'octo'],
      ['channelPolicy', 'joined'],
    ]) {
      const res = await fetch(`${baseUrl}/api/dsh-channel-octo/accounts/${userId}/overrides`, {
        method: 'PUT',
        headers: hdrs,
        body: JSON.stringify({ channelId: groupId, override: { [key]: val } }),
      })
      assert.equal(res.status, 403, `override key "${key}" must return 403`)
      assert.equal((await res.json()).error, 'channel_override_privilege_escalation')
    }

    // Direct BotSupervisor/RuntimeDb defense-in-depth also throws privilege escalation
    assert.throws(
      () => supervisor.saveOverride(userId, groupId, { permission: 'full-access' }),
      (err) => err.code === 'channel_override_privilege_escalation',
    )

    // 2. Official JSON err.server.* 403 MUST fail closed (no WAF fallback); HTML/WAF 403 triggers fallback
    const rt = supervisor.getRuntime(userId)
    cardMode = 'official403'
    const jOfficial = rt.store.addJob('920000000000010', {
      messageId: '920000000000010',
      sender: 'user_1',
      text: 'official 403 test',
      channelType: 1,
      channelId: 'user_1',
    })
    await rt.turnRunner.execute(rt.store.getJob(jOfficial.seq), new AbortController().signal)
    assert.equal(supervisor.doctor(userId).cards.profile, 'compact')
    assert.equal(supervisor.doctor(userId).cards.wafBlockedCount, 0)

    cardMode = 'waf403'
    const jWaf = rt.store.addJob('920000000000011', {
      messageId: '920000000000011',
      sender: 'user_1',
      text: 'waf 403 test',
      channelType: 1,
      channelId: 'user_1',
    })
    await rt.turnRunner.execute(rt.store.getJob(jWaf.seq), new AbortController().signal)
    assert.equal(supervisor.doctor(userId).cards.profile, 'display')
    assert.equal(supervisor.doctor(userId).cards.wafBlockedCount, 1)
    cardMode = 'ok'

    // 3. Review requeue strictly refused when attempts > 0 OR result_id present
    const jAttempted = rt.store.addJob('920000000000001', { messageId: '920000000000001', sender: 'user_1', text: 'a' })
    rt.store.markJobSending(jAttempted.seq)
    rt.store.reviewJob(jAttempted.seq, 'send_unconfirmed')
    const r1 = await fetch(`${baseUrl}/api/dsh-channel-octo/accounts/${userId}/reviews/${jAttempted.seq}`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ action: 'requeue' }),
    })
    assert.equal(r1.status, 409)
    assert.equal((await r1.json()).error, 'requeue_refused')

    const jWithResult = rt.store.addJob('920000000000002', { messageId: '920000000000002', sender: 'user_1', text: 'b' })
    rt.store.db.prepare('UPDATE jobs SET result_id = ? WHERE seq = ?').run('res_123', jWithResult.seq)
    rt.store.reviewJob(jWithResult.seq, 'already_sent')
    const r2 = await fetch(`${baseUrl}/api/dsh-channel-octo/accounts/${userId}/reviews/${jWithResult.seq}`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ action: 'requeue' }),
    })
    assert.equal(r2.status, 409)
    assert.equal((await r2.json()).error, 'requeue_refused')

    // Explicitly unexecuted job (attempts === 0 && !result_id) IS allowed
    const jUnexecuted = rt.store.addJob('920000000000003', { messageId: '920000000000003', sender: 'user_1', text: 'c' })
    rt.store.reviewJob(jUnexecuted.seq, 'never_started')
    const r3 = await fetch(`${baseUrl}/api/dsh-channel-octo/accounts/${userId}/reviews/${jUnexecuted.seq}`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ action: 'requeue' }),
    })
    assert.equal(r3.status, 200)
    // Requeue wakes LaneScheduler immediately, so the job may already be running or sent.
    assert.ok(['queued', 'running', 'ready', 'sending', 'sent'].includes(rt.store.getJob(jUnexecuted.seq).state))

    disposeWeb()
    await supervisor.stop(CLOSE_DEADLINE_MS)
  })
})
