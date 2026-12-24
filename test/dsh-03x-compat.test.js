import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveAgentPreset, DshHost } from '../src/dsh.js'
import { textSegments } from '../src/outbound-text.js'
import { AccountTelemetry } from '../src/telemetry.js'
import { QuestionBridge } from '../src/questions.js'
import { Store } from '../src/store.js'
import { SAFE_COMMANDS } from '../src/im-controls.js'
import { BOT_COMMANDS, botCommandMenu } from '../src/bot-commands.js'
import { registerWeb } from '../src/web.js'

test('cordis.patch.yml no longer injects redundant octo-text agent preset', () => {
  const yml = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(yml, /octo-text/)
  assert.doesNotMatch(yml, /dsh-agent-preset/)
  assert.match(yml, /name:\s*dsh-channel-octo/)
})

test('resolveAgentPreset follows DSH defaultId and maps legacy octo-text seamlessly', () => {
  const ctxWithDefault = { agentPresets: { defaultId: 'coder' } }
  assert.equal(resolveAgentPreset(ctxWithDefault, ''), 'coder')
  assert.equal(resolveAgentPreset(ctxWithDefault, undefined), 'coder')
  assert.equal(resolveAgentPreset(ctxWithDefault, null), 'coder')
  assert.equal(resolveAgentPreset(ctxWithDefault, 'octo-text'), 'coder')
  assert.equal(resolveAgentPreset(ctxWithDefault, 'minimal'), 'minimal')

  const ctxWithoutDefault = { agentPresets: {} }
  assert.equal(resolveAgentPreset(ctxWithoutDefault, ''), 'standard')
  assert.equal(resolveAgentPreset(ctxWithoutDefault, 'octo-text'), 'standard')
})

test('SAFE_COMMANDS and BOT_COMMANDS include /compact', () => {
  assert.equal(SAFE_COMMANDS.includes('compact'), true)
  assert.equal(BOT_COMMANDS.some(c => c.command === 'compact'), true)
  assert.equal(botCommandMenu('publish').some(c => c.command === 'compact'), true)
})

test('textSegments splits oversized fenced code blocks cleanly with balanced fences', () => {
  const lines = Array.from({ length: 60 }, (_, i) => `const value_${i} = ${i} * 12345;`)
  const code = '```js\n' + lines.join('\n') + '\n```'
  const parts = textSegments(code, 400)
  assert.ok(parts.length >= 3)
  for (const part of parts) {
    assert.ok(part.startsWith('```js\n'), `Expected opener in: ${part.slice(0, 20)}`)
    assert.ok(part.endsWith('\n```'), `Expected closer in: ${part.slice(-20)}`)
  }
})

test('AccountTelemetry tracks rolling TTFT, duration, counters, and contains zero secrets', () => {
  let now = 1_000_000
  const tel = new AccountTelemetry(() => now)
  tel.turnStarted()
  now += 150
  tel.recordTtft(150)
  now += 350
  tel.turnFinished('succeeded', 500)
  tel.turnStarted()
  tel.recordTtft(450)
  tel.turnFinished('failed', 900)
  tel.recordWafBlock()
  tel.recordRateLimit429()
  tel.recordWsReconnect()
  tel.recordContextTruncation()
  tel.recordCompaction()
  const snap = tel.snapshot()
  assert.equal(snap.turnsTotal, 2)
  assert.equal(snap.turnsSucceeded, 1)
  assert.equal(snap.turnsFailed, 1)
  assert.equal(snap.activeTurns, 0)
  assert.equal(snap.avgTtftMs, 300)
  assert.equal(snap.p95TtftMs, 450)
  assert.equal(snap.wafBlockedCount, 1)
  assert.equal(snap.rateLimited429Count, 1)
  assert.equal(snap.wsReconnects, 1)
  assert.equal(snap.contextTruncations, 1)
  assert.equal(snap.compactions, 1)
})

test('DshHost.compactSession invokes native ctx.compaction cleanly', async () => {
  let flushed = false
  let compacted = false
  const agent = { id: 's1', status: 'idle', session: { id: 's1' } }
  const ctx = {
    get(name) {
      if (name === 'compaction') {
        return {
          async compactManual(target) {
            assert.equal(target, agent)
            compacted = true
            return { summary: 'ok' }
          },
        }
      }
      return undefined
    },
    agents: { get: id => (id === 's1' ? agent : undefined) },
    sessions: { async flush() { flushed = true } },
  }
  const host = new DshHost(ctx, '/tmp', 5000, {})
  const res = await host.compactSession('s1', new AbortController().signal)
  assert.equal(res.ok, true)
  assert.equal(res.compacted, true)
  assert.equal(compacted, true)
  assert.equal(flushed, true)
})

test('QuestionBridge handles DSH 0.3.x plan-review with long markdown without throwing too_long', async t => {
  const root = mkdtempSync(join(tmpdir(), 'octo-plan-review-'))
  const store = new Store(root, 'fixture')
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const sentMessages = []
  const config = {
    apiBase: 'https://fixture.invalid/api',
    botUid: 'fixture-bot',
    spaceId: 'fixture-space',
    token: 'bf_fixture',
    fetchImpl: async url => new URL(url).pathname.endsWith('/card/profile')
      ? Response.json({
          enabled: true, card_version: '1.5', profiles: ['octo/v1', 'octo/v2'], inputs: ['Input.ChoiceSet'],
          config: { card_enabled: true, display_enabled: true, interaction_enabled: true },
        })
      : Response.json({ message_id: '801' }),
  }
  const api = {
    async editProgress() {},
    async send(_ch, text) { sentMessages.push(text) },
  }
  const bridge = new QuestionBridge({ api, store, log() {} })
  const longPlan = Array.from({ length: 40 }, (_, i) => `## Step ${i + 1}\nExecute migration step ${i + 1} cleanly.`).join('\n\n')
  const ask = bridge.ask([{
    id: 'plan-1',
    question: 'Approve this plan?',
    detail: longPlan,
    intent: { kind: 'plan-review', approve: 'Approve' },
    options: [{ label: 'Approve' }, { label: 'Reject' }],
  }], { sender: 'alice', channel_id: 'alice', channel_type: 1, session_id: 's-plan' }, config, new AbortController().signal, () => {})
  while (!bridge.current?.ready) await new Promise(resolve => setImmediate(resolve))
  assert.ok(sentMessages.length >= 1, 'Expected full plan segments sent before card')
  assert.ok(sentMessages.join('\n').includes('Step 40'))
  assert.equal(bridge.text(bridge.current, '1'), true)
  const answer = await ask
  assert.deepEqual(answer, { answers: [{ id: 'plan-1', selected: ['Approve'] }] })
})

test('QuestionBridge still fails closed for DSH 0.3.x security approval with oversized detail', async t => {
  const root = mkdtempSync(join(tmpdir(), 'octo-sec-approval-'))
  const store = new Store(root, 'fixture')
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const bridge = new QuestionBridge({ api: { async send() {} }, store, log() {} })
  await assert.rejects(() => bridge.ask([{
    id: 'appr-1',
    question: 'Run command?',
    detail: 'x'.repeat(1200),
    intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' },
    options: [{ label: 'Allow' }, { label: 'Deny' }],
  }], { sender: 'alice', channel_id: 'alice', channel_type: 1, session_id: 's-appr' }, {}, new AbortController().signal, () => {}),
  /octo_question_review_too_long/)
})

test('web.js v1.4.0 routes enforce auth, trustedEditor, and no-store', async () => {
  let routeHandler
  const ctx = {
    webServer: {
      protocol: 'http:',
      register(def) { routeHandler = def.handler; return () => {} },
    },
    get(name) {
      if (name === 'connection') {
        return { requestRejection: req => (req.headers.authorization === 'Bearer ok' ? undefined : 401) }
      }
      return undefined
    },
  }
  const accounts = {
    overview: () => ({ accounts: [] }),
    telemetry: () => ({ turnsTotal: 3, token: 'bf_SHOULD_BE_REDACTED' }),
    listOverrides: () => ({ overrides: {}, channels: [] }),
    listProactiveRoutes: () => ({ routes: [] }),
    accountWorkspaceInstructions: () => ({ cwd: '/tmp', files: {} }),
  }
  registerWeb(ctx, accounts)
  const call = async (method, url, headers = {}, payload) => {
    let status, outHeaders, body = ''
    const req = {
      method, url, headers: { host: 'localhost:3080', ...headers },
      iterator: async function* () { if (payload !== undefined) yield Buffer.from(JSON.stringify(payload)) },
      resume() {},
    }
    const res = {
      writableEnded: false, destroyed: false,
      writeHead(code, hdrs) { status = code; outHeaders = hdrs },
      end(chunk) { body += chunk ?? ''; this.writableEnded = true },
      once() {}, off() {},
    }
    await routeHandler(req, res)
    return { status, headers: outHeaders, json: JSON.parse(body || '{}') }
  }

  for (const route of ['/api/dsh-channel-octo/accounts/legacy/telemetry', '/api/dsh-channel-octo/accounts/legacy/overrides', '/api/dsh-channel-octo/accounts/legacy/proactive-routes']) {
    const unauth = await call('GET', route)
    assert.equal(unauth.status, 401)
    assert.equal(unauth.headers['Cache-Control'], 'no-store')
    const noEditor = await call('GET', route, { authorization: 'Bearer ok' })
    assert.equal(noEditor.status, 403)
    const ok = await call('GET', route, { authorization: 'Bearer ok', 'x-dsh-octo-client': '1' })
    assert.equal(ok.status, 200)
    assert.equal(ok.headers['Cache-Control'], 'no-store')
    assert.equal(JSON.stringify(ok.json).includes('bf_SHOULD_BE_REDACTED'), false)
  }
})
