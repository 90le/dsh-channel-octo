import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import {
  AccountRegistryService,
  AccountTelemetry,
  BotSupervisor,
  EcoService,
  OpsService,
  ProactiveService,
  RecoveryService,
  TurnRunner,
} from '../src/app/index.ts'
import { ChannelApi } from '../src/infra/channel-api/index.ts'
import { OctoClient, OctoError, brandOctoError } from '../src/infra/octo/index.ts'
import { RegistryDb, RuntimeDb } from '../src/infra/sqlite/index.ts'

const tempDirs = []
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-octo-app-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup races on Windows.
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

function makeMockCtx(cwd, options = {}) {
  const services = new Map(Object.entries(options.services ?? {}))
  return {
    get: (name) => services.get(name),
    logger: () => ({ info() {}, warn() {}, error() {} }),
    on: () => () => {},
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
    ...(options.extra ?? {}),
  }
}

function makeFakeFetch({ botUid = 'bot_user_1', spaceId = 'space_1' } = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    calls.push({ url: u, method: init.method ?? 'GET', body: init.body })

    if (u.endsWith('/v1/auth/verify-bot')) {
      return new Response(JSON.stringify({ bot_uid: botUid, space_id: spaceId, owner_uid: 'owner_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.includes('/v1/bot/messages/sync')) {
      return new Response(JSON.stringify({ messages: [], more: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.includes('/v1/bot/groups?')) {
      return new Response(JSON.stringify({
        groups: [{ group_no: 'a'.repeat(32), space_id: spaceId, name: 'Test Group', status: 1 }],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.endsWith(`/v1/bot/groups/${'a'.repeat(32)}/members`)) {
      return new Response(JSON.stringify({
        members: [
          { uid: botUid, name: 'Bot', robot: 1, status: 1 },
          { uid: 'user_1', name: 'Alice', robot: 0, status: 1 },
        ],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.endsWith(`/v1/bot/groups/${'a'.repeat(32)}`)) {
      return new Response(JSON.stringify({
        group_no: 'a'.repeat(32),
        name: 'Test Group',
        status: 1,
      }), {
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
    if (u.endsWith('/v1/bot/sendMessage')) {
      return new Response(JSON.stringify({ message_id: String(100000000000000 + calls.length) }), {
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
    if (u.endsWith('/v1/bot/events')) {
      return new Response(JSON.stringify({ status: 1, results: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ status: 200 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  return { fetchImpl, calls }
}

function makeFakeDsh(overrides = {}) {
  const calls = { run: [], compact: [] }
  return {
    calls,
    capabilities: () => ({}),
    exists: async () => true,
    transcribeAudio: async () => 'fallback voice text',
    compactSession: async (sessionId, _signal, profile) => {
      calls.compact.push({ sessionId, profile })
      return { ok: true, compacted: true }
    },
    run: async (session, text, onCreated, _signal, _rules, onStage) => {
      calls.run.push({ session, text })
      if (!session.created) await onCreated()
      onStage?.('running')
      onStage?.('responding')
      return `echo:${text}`
    },
    ...overrides,
  }
}

describe('v3 app services integration', () => {
  it('AccountTelemetry emits full AccountMetrics including turnsTotal and prunes >24h', () => {
    let now = 1_700_000_000_000
    const telemetry = new AccountTelemetry('11111111-1111-4111-8111-111111111111', { now: () => now })

    const t1 = telemetry.beginTurn(now)
    now += 120
    t1.markTtft(now)
    now += 380
    t1.finish('succeeded', now)

    const t2 = telemetry.beginTurn(now)
    now += 50
    t2.finish('failed', now)

    telemetry.recordWafBlock(now)
    telemetry.recordCompaction(now)
    telemetry.setReviewCount(2, now)

    const m = telemetry.metrics(now)
    assert.equal(m.turnsTotal, 2)
    assert.equal(m.turnsSucceeded, 1)
    assert.equal(m.turnsFailed, 1)
    assert.equal(m.turnsStopped, 0)
    assert.equal(m.activeTurns, 0)
    assert.equal(m.avgTtftMs, 120)
    assert.equal(m.p95TtftMs, 120)
    assert.equal(m.avgDurationMs, 275)
    assert.equal(m.wafBlocks, 1)
    assert.equal(m.compactions, 1)
    assert.equal(m.reviewCount, 2)

    // Advance past 24h window -> rolling metrics expire.
    now += 24 * 60 * 60 * 1000 + 1
    const after = telemetry.metrics(now)
    assert.equal(after.turnsTotal, 0)
    assert.equal(after.wafBlocks, 0)
    assert.equal(after.compactions, 0)
  })

  it('listOverrides and listChannels work with real RuntimeDb (no Map.map() crash)', async () => {
    const dataDir = makeTempDir()
    const vault = makeMemoryVault()
    const { fetchImpl, calls } = makeFakeFetch()
    const ctx = makeMockCtx(dataDir, { services: { credentials: vault } })

    const supervisor = new BotSupervisor({
      dataDir,
      ctx,
      credentials: vault,
      fetchImpl,
      disableRealtime: true,
      createDshHost: () => makeFakeDsh(),
    })

    const serverRev = supervisor.registry.getServerConfig().revision
    const { account } = await supervisor.createAccount({
      revision: serverRev,
      account: {
        label: 'Test Bot',
        token: 'bf_secret_token_never_stored_in_sqlite_1234',
        cwd: dataDir,
      },
    })

    await supervisor.start()

    // Ensure raw token is NOT persisted in registry.sqlite!
    const rawDbBytes = readFileSync(join(dataDir, 'registry.sqlite'), 'latin1')
    assert.equal(rawDbBytes.includes('bf_secret_token_never_stored_in_sqlite_1234'), false)

    const rt = supervisor.getRuntime(account.id)
    assert.ok(rt)
    const groupId = 'a'.repeat(32)
    rt.store.rememberNavigationNames([[2, groupId, 'Engineering Group']])
    rt.store.saveChannelOverride(groupId, { provider: 'deepseek', model: 'deepseek-reasoner' })

    // Previously crashed in v2 because it called .map() on a Map!
    const overridesRes = supervisor.listOverrides(account.id)
    assert.equal(overridesRes.accountId, account.id)
    assert.equal(overridesRes.overrides[groupId]?.model, 'deepseek-reasoner')
    assert.ok(Array.isArray(overridesRes.channels))
    assert.equal(overridesRes.channels.length, 1)
    assert.equal(overridesRes.channels[0].channelId, groupId)
    assert.equal(overridesRes.channels[0].source, 'local')

    // Reject privilege escalation on override write.
    assert.throws(
      () => supervisor.saveOverride(account.id, groupId, { permission: 'full-access' }),
      (err) => err.code === 'channel_override_privilege_escalation',
    )

    const channelsRes = await supervisor.listChannels(account.id, { refresh: true })
    assert.equal(channelsRes.accountId, account.id)
    assert.equal(channelsRes.liveFetched, true)
    assert.ok(Array.isArray(channelsRes.channels))
    assert.ok(channelsRes.channels.some((c) => c.channelId === groupId))

    await supervisor.stop()
  })

  it('ProactiveService enforces rate limits and idempotency across a simulated restart', async () => {
    const dataDir = makeTempDir()
    const dbPath = join(dataDir, 'registry.sqlite')
    const vault = makeMemoryVault()
    const { fetchImpl, calls } = makeFakeFetch()

    const reg1 = new RegistryDb(dbPath)
    const regService = new AccountRegistryService({ registry: reg1, credentials: vault, fetchImpl })
    const entry = await regService.createAccount({
      revision: reg1.getServerConfig().revision,
      account: {
        label: 'Proactive Bot',
        token: 'bf_proactive_token_9876543210',
        cwd: dataDir,
      },
    })

    const sent = []
    let now = 1_700_000_000_000
    const makeSender = () => ({
      verifyAccess: async () => true,
      sendText: async (_id, _route, text) => {
        sent.push(text)
        return `msg_${sent.length}`
      },
      sendCard: async () => 'card_1',
    })

    const svc1 = new ProactiveService({
      registry: reg1,
      sender: makeSender(),
      now: () => now,
    })

    const groupId = 'b'.repeat(32)
    svc1.saveRoute(entry.account.id, {
      channel_type: 2,
      channel_id: groupId,
      label: 'Alerts',
      enabled: true,
      rateLimit: { max: 2, windowMs: 60_000 },
      quietHours: null,
    })

    const r1 = await svc1.push(entry.account.id, {
      channel_type: 2,
      channel_id: groupId,
      idempotencyKey: 'idem-key-1',
      text: 'alert 1',
    })
    assert.equal(r1.ok, true)
    assert.equal(sent.length, 1)

    // Close DB and re-open to simulate full process restart!
    reg1.close()

    const reg2 = new RegistryDb(dbPath)
    const svc2 = new ProactiveService({
      registry: reg2,
      sender: makeSender(),
      now: () => now,
    })

    // Duplicate idempotency key MUST still be blocked after restart!
    const dup = await svc2.push(entry.account.id, {
      channel_type: 2,
      channel_id: groupId,
      idempotencyKey: 'idem-key-1',
      text: 'alert 1 duplicate',
    })
    assert.equal(dup.ok, false)
    assert.equal(dup.blocked, true)
    assert.equal(dup.reason, 'duplicate_idempotency_key')

    // Second unique key passes (2 / 2 in window).
    const r2 = await svc2.push(entry.account.id, {
      channel_type: 2,
      channel_id: groupId,
      idempotencyKey: 'idem-key-2',
      text: 'alert 2',
    })
    assert.equal(r2.ok, true)
    assert.equal(sent.length, 2)

    // Third key MUST be rate limited across restart!
    const r3 = await svc2.push(entry.account.id, {
      channel_type: 2,
      channel_id: groupId,
      idempotencyKey: 'idem-key-3',
      text: 'alert 3',
    })
    assert.equal(r3.ok, false)
    assert.equal(r3.blocked, true)
    assert.equal(r3.reason, 'rate_limited')
    assert.equal(sent.length, 2)

    reg2.close()
  })

  it('overview() includes real non-zero metrics.turnsTotal and doctor() reports real WAF fallback state', async () => {
    const dataDir = makeTempDir()
    const vault = makeMemoryVault()
    const { fetchImpl, calls } = makeFakeFetch()
    const ctx = makeMockCtx(dataDir, { services: { credentials: vault } })
    const sseEvents = []

    const supervisor = new BotSupervisor({
      dataDir,
      ctx,
      credentials: vault,
      fetchImpl,
      disableRealtime: true,
      createDshHost: () => makeFakeDsh(),
    })
    const unsubscribe = supervisor.subscribeEvents((ev) => sseEvents.push(ev))
    assert.equal(sseEvents[0].type, 'ready')

    const { account } = await supervisor.createAccount({
      revision: supervisor.registry.getServerConfig().revision,
      account: {
        label: 'Metrics Bot',
        token: 'bf_metrics_token_1234567890',
        cwd: dataDir,
      },
    })
    await supervisor.start()

    const rt = supervisor.getRuntime(account.id)
    assert.ok(rt)

    // Execute a real turn through RuntimeDb + TurnRunner.
    const added = rt.store.addJob('900000000000001', {
      messageId: '900000000000001',
      sender: 'user_1',
      text: 'hello v3',
      channelType: 1,
      channelId: 'user_1',
    })
    assert.equal(added.inserted, true)
    const job = rt.store.getJob(added.seq)
    await rt.turnRunner.execute(job, new AbortController().signal)

    const overview = supervisor.overview()
    const summary = overview.accounts.find((a) => a.id === account.id)
    assert.ok(summary)
    assert.equal(summary.metrics.turnsTotal, 1)
    assert.equal(summary.metrics.turnsSucceeded, 1)

    // Official JSON business 403 must FAIL CLOSED (no WAF fallback, count stays 0).
    const official403 = brandOctoError(new OctoError('http_403', 403), {
      status: 403,
      apiCode: 'api_permission_denied',
      officialCode: 'err.server.bot_api.not_group_member',
    })
    const officialDecision = rt.turnRunner.recordCardError(official403)
    assert.equal(officialDecision.fellBack, false)
    assert.equal(officialDecision.reason, 'official_business_403')
    assert.equal(supervisor.doctor(account.id).cards.profile, 'compact')
    assert.equal(supervisor.doctor(account.id).cards.wafBlockedCount, 0)

    // Real HTML/WAF 403 MUST trigger fallback compact -> display and surface in doctor()!
    const waf403 = brandOctoError(new OctoError('http_403', 403), {
      status: 403,
      apiCode: 'api_permission_denied',
    })
    const wafDecision = rt.turnRunner.recordCardError(waf403)
    assert.equal(wafDecision.fellBack, true)
    assert.equal(wafDecision.profile, 'display')

    const doctor = supervisor.doctor(account.id)
    assert.equal(doctor.cards.profile, 'display')
    assert.equal(doctor.cards.wafBlockedCount, 1)
    const cardCheck = doctor.checks.find((c) => c.id === 'cards')
    assert.equal(cardCheck.level, 'warn')
    assert.match(cardCheck.detail, /wafBlockedCount=1/)

    assert.ok(sseEvents.some((e) => e.type === 'metrics.updated'))
    unsubscribe()
    await supervisor.stop()
  })

  it('/new starts a clean session with NO handoff summary; /compact invokes DshHost.compactSession', async () => {
    const dataDir = makeTempDir()
    const { fetchImpl, calls } = makeFakeFetch()
    const fakeDsh = makeFakeDsh()
    const store = new RuntimeDb(join(dataDir, 'runtime.sqlite'), 'bot_user_1')
    const telemetry = new AccountTelemetry('22222222-2222-4222-8222-222222222222')
    const api = new OctoClient({ apiBase: 'https://im.deepminer.com.cn/api', token: 'bf_cmd_test_123456', fetchImpl })
    const account = {
      id: '22222222-2222-4222-8222-222222222222',
      label: 'Cmd Bot',
      botUid: 'bot_user_1',
      spaceId: 'space_1',
      botKind: 'user',
      cwd: dataDir,
      transport: 'websocket',
      enabled: true,
      permission: 'default',
      toolScope: 'private',
      senderPolicy: 'octo',
      allowedUids: ['user_1'],
      channelPolicy: 'joined',
      allowedGroupIds: [],
      allowedThreadIds: [],
      mentionPolicy: 'required',
      threadRuleMode: 'thread-only',
      progress: 'off',
      progressExpansion: 'collapsed',
      timeoutMs: 180_000,
      maxConcurrentTurns: 4,
      idleMinutes: 0,
      sendMode: 'queue',
      dmCommands: 'safe',
      groupCommands: 'safe',
      allowFiles: false,
      autoTranscribeVoice: false,
    }
    const channelApi = new ChannelApi({
      request: (p, b, s, o) => api.requestRaw(p, b, s, o),
      config: { botUid: 'bot_user_1', spaceId: 'space_1', botKind: 'user', transport: 'websocket' },
    })

    const runner = new TurnRunner({
      accountId: account.id,
      getAccount: () => account,
      getBotConfig: () => ({
        botUid: account.botUid,
        spaceId: account.spaceId,
        botKind: account.botKind,
        transport: account.transport,
        senderPolicy: 'octo',
        channelPolicy: 'joined',
        mentionPolicy: 'required',
        allowed: new Set(['user_1']),
      }),
      getApiBase: () => 'https://im.deepminer.com.cn/api',
      getToken: () => 'bf_cmd_test_123456',
      store,
      api,
      channelApi,
      dsh: fakeDsh,
      telemetry,
      ownerUid: 'user_1',
      fetchImpl,
    })

    // Seed an existing conversation session.
    const initial = store.session('user_1', 0, Date.now(), false)
    store.sessionCreated('user_1', initial.session_id)

    // /new rotates to a fresh session WITHOUT invoking DshHost.run() (zero handoff summary!).
    const newJobAdd = store.addJob('900000000000101', {
      messageId: '900000000000101',
      sender: 'user_1',
      text: '/new',
      channelType: 1,
      channelId: 'user_1',
    })
    await runner.execute(store.getJob(newJobAdd.seq), new AbortController().signal)

    const rotated = store.session('user_1', 0, Date.now(), false)
    assert.notEqual(rotated.session_id, initial.session_id)
    assert.equal(rotated.created, 0)
    assert.equal(fakeDsh.calls.run.length, 0)

    // /compact calls DshHost.compactSession on the active session and increments compactions.
    const compactJobAdd = store.addJob('900000000000102', {
      messageId: '900000000000102',
      sender: 'user_1',
      text: '/compact',
      channelType: 1,
      channelId: 'user_1',
    })
    await runner.execute(store.getJob(compactJobAdd.seq), new AbortController().signal)

    assert.equal(fakeDsh.calls.compact.length, 1)
    assert.equal(fakeDsh.calls.compact[0].sessionId, rotated.session_id)
    assert.equal(telemetry.metrics().compactions, 1)

    store.close()
  })

  it('RecoveryService has ZERO idle timer when no open cards and recovery is idle', () => {
    const dataDir = makeTempDir()
    const { fetchImpl, calls } = makeFakeFetch()
    const store = new RuntimeDb(join(dataDir, 'runtime.sqlite'), 'bot_user_1')
    const api = new OctoClient({ apiBase: 'https://im.deepminer.com.cn/api', token: 'bf_rec_123456', fetchImpl })

    const recovery = new RecoveryService({
      store,
      api,
      getBotConfig: () => ({
        botUid: 'bot_user_1',
        spaceId: 'space_1',
        botKind: 'user',
        transport: 'websocket',
        senderPolicy: 'octo',
        channelPolicy: 'joined',
        mentionPolicy: 'required',
        allowed: new Set(),
      }),
      transport: () => 'websocket',
      pollIntervalMs: 500,
    })

    recovery.start()
    assert.equal(recovery.isIdle, true)
    assert.equal(recovery.hasActiveTimer, false)

    // Opening a card arms the timer; closing it disarms immediately.
    recovery.notifyCardOpened('card_1')
    assert.equal(recovery.isIdle, false)
    assert.equal(recovery.hasActiveTimer, true)

    recovery.notifyCardClosed('card_1')
    assert.equal(recovery.isIdle, true)
    assert.equal(recovery.hasActiveTimer, false)

    recovery.stop()
    store.close()
  })

  it('OpsService enforces review requeue safety, redacts exports, and creates atomic backups', async () => {
    const dataDir = makeTempDir()
    const backupDir = join(dataDir, 'backups')
    const vault = makeMemoryVault()
    const { fetchImpl, calls } = makeFakeFetch()
    const reg = new RegistryDb(join(dataDir, 'registry.sqlite'))
    const regService = new AccountRegistryService({ registry: reg, credentials: vault, fetchImpl })
    const entry = await regService.createAccount({
      revision: reg.getServerConfig().revision,
      account: {
        label: 'Ops Bot',
        token: 'bf_ops_secret_token_should_never_export',
        cwd: dataDir,
      },
    })
    const store = new RuntimeDb(join(dataDir, 'runtime.sqlite'), entry.account.botUid)

    const ops = new OpsService({
      registry: reg,
      getRuntimeStore: (id) => (id === entry.account.id ? store : null),
      getAccountStatus: () => 'online',
      getTelemetry: () => null,
      getCardHealth: () => ({ profile: 'compact', wafBlockedCount: 0, lastWafAt: null }),
      backupDir,
    })

    // Job 1: attempted send -> requeue MUST be refused!
    const j1 = store.addJob('900000000000201', { messageId: '900000000000201', sender: 'user_1', text: 'hi' })
    store.markJobSending(j1.seq)
    store.reviewJob(j1.seq, 'send_unconfirmed')
    assert.throws(
      () => ops.disposeReview(entry.account.id, j1.seq, 'requeue'),
      (err) => err.code === 'requeue_refused',
    )

    // Job 2: explicitly unexecuted (attempts === 0 && !result_id) -> requeue allowed!
    const j2 = store.addJob('900000000000202', { messageId: '900000000000202', sender: 'user_1', text: 'hello' })
    store.reviewJob(j2.seq, 'never_started')
    const requeued = ops.disposeReview(entry.account.id, j2.seq, 'requeue')
    assert.equal(requeued.ok, true)
    assert.equal(store.getJob(j2.seq).state, 'queued')

    // Export config MUST never include raw token or secretRef.
    const exported = JSON.stringify(ops.exportConfig())
    assert.equal(exported.includes('bf_ops_secret_token_should_never_export'), false)
    assert.equal(exported.includes('secretRef'), false)

    // Import strips injected secret keys cleanly.
    const imp = ops.importConfig({
      accounts: [{ id: entry.account.id, label: 'Ops Bot Renamed', token: 'bf_evil_token' }],
    })
    assert.equal(imp.ok, true)
    assert.equal(imp.importedAccounts, 1)
    assert.ok(imp.strippedKeys.some((k) => k.endsWith('.token')))

    // Upgrade check reports non-idle because j1 is in review (actually review isn't active), j2 IS queued!
    const check = ops.upgradeCheck({ accountId: entry.account.id, backup: true })
    assert.equal(check.idle, false)
    assert.equal(check.backups.length, 1)
    assert.equal(check.backups[0].ok, true)

    store.close()
    reg.close()
  })

  it('EcoService supports batch applyEcoToWorkspaces', () => {
    const ws1 = makeTempDir()
    const ws2 = makeTempDir()
    writeFileSync(join(ws1, 'AGENTS.md'), '# Existing Agents\n', 'utf8')

    const eco = new EcoService({
      resolveCwd: (id) => (id === 'acc-1' ? ws1 : id === 'acc-2' ? ws2 : null),
      exec: () => 'octo-cli 1.2.3',
    })

    const res = eco.applyEcoToWorkspaces(['acc-1', 'acc-2', 'missing'])
    assert.deepEqual(
      res.results.map((r) => [r.accountId, r.ok]),
      [['acc-1', true], ['acc-2', true], ['missing', false]],
    )
    assert.match(readFileSync(join(ws1, 'AGENTS.md'), 'utf8'), /dsh-octo-cli:start/)
    assert.match(readFileSync(join(ws2, 'AGENTS.md'), 'utf8'), /dsh-octo-cli:start/)
  })

  it('accepts both aggregate accountRevision and per-entity revision while rejecting stale revisions', async () => {
    const dataDir = makeTempDir()
    const vault = makeMemoryVault()
    const { fetchImpl, calls } = makeFakeFetch()
    const ctx = makeMockCtx(dataDir, { services: { credentials: vault } })

    const supervisor = new BotSupervisor({
      dataDir,
      ctx,
      credentials: vault,
      fetchImpl,
      disableRealtime: true,
      createDshHost: () => makeFakeDsh(),
    })

    const { account } = await supervisor.createAccount({
      revision: supervisor.registry.getServerConfig().revision,
      account: {
        label: 'Rev Bot',
        token: 'bf_revision_token_1234567890',
        cwd: dataDir,
      },
    })
    await supervisor.start()

    // 1. Aggregate accountRevision succeeds for saveServerEndpoint, updateAccount,
    //    setAccountEnabled, saveAccountRules, reconnectAccount, updateBotCommands.
    const agg0 = supervisor.overview().accountRevision
    supervisor.saveServerEndpoint({
      endpoint: 'https://octo.example.com/api',
      revision: agg0,
    })
    assert.equal(supervisor.registry.getServerConfig().endpoint, 'https://octo.example.com/api')

    const agg1 = supervisor.overview().accountRevision
    assert.notEqual(agg1, agg0)
    await supervisor.updateAccount(account.id, {
      revision: agg1,
      account: { label: 'Rev Bot Updated' },
    })
    assert.equal(supervisor.registry.requireEntry(account.id).account.label, 'Rev Bot Updated')

    const agg2 = supervisor.overview().accountRevision
    await supervisor.saveAccountRules(account.id, {
      revision: agg2,
      settings: { maxConcurrentTurns: 2 },
    })
    assert.equal(supervisor.registry.requireEntry(account.id).account.maxConcurrentTurns, 2)

    const agg3 = supervisor.overview().accountRevision
    await supervisor.setAccountEnabled(account.id, false, agg3)
    assert.equal(supervisor.registry.requireEntry(account.id).account.enabled, false)

    const agg4 = supervisor.overview().accountRevision
    await supervisor.setAccountEnabled(account.id, true, agg4)
    assert.equal(supervisor.registry.requireEntry(account.id).account.enabled, true)

    const agg5 = supervisor.overview().accountRevision
    await supervisor.reconnectAccount(account.id, agg5)
    const cmdRes = await supervisor.updateBotCommands(account.id, 'publish', agg5)
    assert.equal(cmdRes.ok, true)

    // 2. Per-entity revision UUID also succeeds.
    const entityRev = supervisor.registry.requireEntry(account.id).revision
    await supervisor.updateAccount(account.id, {
      revision: entityRev,
      account: { label: 'Rev Bot Entity' },
    })
    assert.equal(supervisor.registry.requireEntry(account.id).account.label, 'Rev Bot Entity')

    const serverRev = supervisor.registry.getServerConfig().revision
    supervisor.saveServerEndpoint({
      endpoint: 'https://im.deepminer.com.cn/api',
      revision: serverRev,
    })

    // 3. Stale aggregate hash & stale entity UUID MUST fail closed!
    assert.throws(
      () => supervisor.saveServerEndpoint({ endpoint: 'https://evil.example.com/api', revision: agg0 }),
      (err) => err.code === 'settings_changed',
    )
    await assert.rejects(
      () => supervisor.updateAccount(account.id, { revision: entityRev, account: { label: 'Stale' } }),
      (err) => err.code === 'account_changed',
    )
    await assert.rejects(
      () => supervisor.saveAccountRules(account.id, { revision: agg1, settings: { maxConcurrentTurns: 3 } }),
      (err) => err.code === 'settings_changed',
    )
    await assert.rejects(
      () => supervisor.setAccountEnabled(account.id, false, agg1),
      (err) => err.code === 'account_changed',
    )
    await assert.rejects(
      () => supervisor.reconnectAccount(account.id, agg1),
      (err) => err.code === 'account_changed',
    )
    await assert.rejects(
      () => supervisor.updateBotCommands(account.id, 'clear', agg1),
      (err) => err.code === 'account_changed',
    )
    await assert.rejects(
      () => supervisor.removeAccount(account.id, agg1),
      (err) => err.code === 'account_changed',
    )

    // Removing with current aggregate accountRevision succeeds.
    const latestAgg = supervisor.overview().accountRevision
    const removed = await supervisor.removeAccount(account.id, latestAgg)
    assert.equal(removed.ok, true)

    await supervisor.stop()
  })

  it('unwraps DSH Vault { value } credential objects and defaults App Bots to websocket transport', async () => {
    const dir = makeTempDir()
    const map = new Map()
    const dshVault = {
      set: async (k, v) => { map.set(k, v) },
      resolve: async (k) => (map.has(k) ? { value: map.get(k) } : undefined),
      unset: async (k) => { map.delete(k) },
    }
    const fetchImpl = async (url) => {
      const u = String(url)
      if (u.endsWith('/v1/auth/verify-bot')) {
        return new Response(JSON.stringify({ bot_uid: 'user_bot_99', space_id: 'space_99', owner_uid: 'owner_99' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (u.endsWith('/v1/bot/register')) {
        return new Response(JSON.stringify({
          robot_id: 'app_test_bot',
          owner_uid: 'owner_99',
          im_token: 'im_tok_99',
          ws_url: 'wss://ws.example.invalid/ws',
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const registryDb = new RegistryDb(join(dir, 'registry.sqlite'))
    const registry = new AccountRegistryService({
      registry: registryDb,
      ctx: makeMockCtx(dir, { services: { credentials: dshVault } }),
      credentials: dshVault,
      fetchImpl,
      defaultCwd: dir,
    })

    const userCreated = await registry.createAccount({
      revision: registry.accountRevision(),
      account: { label: 'User Bot', token: 'bf_fixture_vault_object_token', cwd: dir, enabled: true },
    })
    assert.equal(await registry.resolveToken(userCreated), 'bf_fixture_vault_object_token')
    assert.equal(userCreated.account.transport, 'websocket')

    const appCreated = await registry.createAccount({
      revision: registry.accountRevision(),
      account: { label: 'App Bot', token: 'app_fixture_vault_object_token', cwd: dir, enabled: true },
    })
    assert.equal(await registry.resolveToken(appCreated), 'app_fixture_vault_object_token')
    assert.equal(appCreated.account.transport, 'websocket')

    registryDb.close()
  })

  it('updateBotCommands calls POST /v1/bot/setCommands and rejects App Bots', async () => {
    const dataDir = makeTempDir()
    const vault = makeMemoryVault()
    const { fetchImpl, calls } = makeFakeFetch()
    const ctx = makeMockCtx(dataDir, { services: { credentials: vault } })

    const supervisor = new BotSupervisor({
      dataDir,
      ctx,
      credentials: vault,
      fetchImpl: async (url, init = {}) => {
        if (String(url).endsWith('/v1/bot/register')) {
          return new Response(JSON.stringify({
            robot_id: 'app_cmd_bot',
            owner_uid: 'owner_1',
            im_token: 'im_tok_cmd',
            ws_url: 'wss://ws.example.invalid/ws',
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return fetchImpl(url, init)
      },
      disableRealtime: true,
      createDshHost: () => makeFakeDsh(),
    })

    const { account: userBot } = await supervisor.createAccount({
      revision: supervisor.registry.getServerConfig().revision,
      account: { label: 'User Cmd Bot', token: 'bf_cmd_menu_token_1234', cwd: dataDir },
    })
    const { account: appBot } = await supervisor.createAccount({
      revision: supervisor.registry.getServerConfig().revision,
      account: { label: 'App Cmd Bot', token: 'app_cmd_menu_token_1234', cwd: dataDir },
    })
    await supervisor.start()

    const rev = supervisor.overview().accountRevision
    const pubRes = await supervisor.updateBotCommands(userBot.id, 'publish', rev)
    assert.equal(pubRes.ok, true)
    assert.equal(pubRes.action, 'publish')

    const clrRes = await supervisor.updateBotCommands(userBot.id, 'clear', rev)
    assert.equal(clrRes.ok, true)
    assert.equal(clrRes.action, 'clear')

    const cmdCalls = calls.filter((c) => c.url.endsWith('/v1/bot/setCommands'))
    assert.equal(cmdCalls.length, 2)
    assert.equal(cmdCalls[0].method, 'POST')
    assert.equal(JSON.parse(cmdCalls[0].body).commands.length, 8)
    assert.equal(cmdCalls[1].method, 'POST')
    assert.deepEqual(JSON.parse(cmdCalls[1].body).commands, [])

    await assert.rejects(
      () => supervisor.updateBotCommands(appBot.id, 'publish', rev),
      (err) => err.code === 'app_bot_operation_unavailable',
    )

    await supervisor.stop()
  })

  it('BotSupervisor admits camelCase WukongMessage frames and replies to /help over realtime WS', async () => {
    const { createCipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes } = await import('node:crypto')
    const { WebSocketServer } = await import('ws')
    const { encodeWukongFrame } = await import('../src/infra/octo/wukong.ts')

    const serverKeys = generateKeyPairSync('x25519')
    const serverPubRaw = serverKeys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')
    const salt = randomBytes(16).toString('hex')
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise((r) => wss.once('listening', r))
    const { port } = wss.address()

    const writeStr = (s) => {
      const b = Buffer.from(s)
      const h = Buffer.alloc(2)
      h.writeUInt16BE(b.length)
      return Buffer.concat([h, b])
    }
    const writeU64 = (n) => {
      const b = Buffer.alloc(8)
      b.writeBigUInt64BE(n)
      return b
    }
    const writeU32 = (n) => {
      const b = Buffer.alloc(4)
      b.writeUInt32BE(n)
      return b
    }

    wss.on('connection', (socket) => {
      socket.on('message', (data) => {
        const buf = Buffer.from(data)
        if ((buf[0] >> 4) !== 1) return
        let off = 4
        const skipStr = () => {
          const len = buf.readUInt16BE(off)
          off += 2
          const s = buf.subarray(off, off + len).toString()
          off += len
          return s
        }
        skipStr(); skipStr(); skipStr()
        off += 8
        const clientPubB64 = skipStr()
        const clientKey = createPublicKey({
          format: 'der',
          type: 'spki',
          key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), Buffer.from(clientPubB64, 'base64')]),
        })
        const secret = diffieHellman({ privateKey: serverKeys.privateKey, publicKey: clientKey }).toString('base64')
        const aesKey = Buffer.from(createHash('md5').update(secret).digest('hex').slice(0, 16))
        const iv = Buffer.from(salt).subarray(0, 16)
        const connack = Buffer.concat([Buffer.from([4]), writeU64(1n), Buffer.from([1]), writeStr(serverPubRaw), writeStr(salt), writeU64(0n)])
        socket.send(encodeWukongFrame(2, connack, 1))

        const encrypt = (v) => {
          const c = createCipheriv('aes-128-cbc', aesKey, iv)
          return Buffer.concat([c.update(v, 'utf8'), c.final()]).toString('base64')
        }
        const messageId = 9007199254741234n
        const messageSeq = 7
        const clientNo = 'c_help_1'
        const ts = Math.floor(Date.now() / 1000)
        const fromUid = 'user_1'
        const channelId = 'user_1'
        const channelType = 1
        const payload = encrypt(JSON.stringify({ type: 1, content: '/help' }))
        const msgKey = createHash('md5').update(encrypt(`${messageId}${messageSeq}${clientNo}${ts}${fromUid}${channelId}${channelType}${payload}`)).digest('hex')
        const recvBody = Buffer.concat([
          Buffer.from([0]),
          writeStr(msgKey),
          writeStr(fromUid),
          writeStr(channelId),
          Buffer.from([channelType]),
          writeU32(0),
          writeStr(clientNo),
          writeU64(messageId),
          writeU32(messageSeq),
          writeU32(ts),
          Buffer.from(payload),
        ])
        socket.send(encodeWukongFrame(5, recvBody))
      })
    })

    const dataDir = makeTempDir()
    const vault = makeMemoryVault()
    const { fetchImpl, calls } = makeFakeFetch()
    const ctx = makeMockCtx(dataDir, { services: { credentials: vault } })

    const supervisor = new BotSupervisor({
      dataDir,
      ctx,
      credentials: vault,
      fetchImpl: async (url, init = {}) => {
        if (String(url).endsWith('/v1/bot/register')) {
          return new Response(JSON.stringify({
            robot_id: 'bot_user_1',
            im_token: 'im_tok_rt',
            ws_url: `ws://127.0.0.1:${port}`,
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return fetchImpl(url, init)
      },
      disableRealtime: false,
      createDshHost: () => makeFakeDsh(),
    })

    await supervisor.createAccount({
      revision: supervisor.registry.getServerConfig().revision,
      account: { label: 'WS Bot', token: 'bf_ws_reply_token_1234', cwd: dataDir },
    })
    await supervisor.start()

    // Wait up to 2s for /help reply to be sent via POST /v1/bot/sendMessage.
    const deadline = Date.now() + 2000
    while (Date.now() < deadline && !calls.some((c) => c.url.endsWith('/v1/bot/sendMessage'))) {
      await new Promise((r) => setTimeout(r, 25))
    }

    const sendCalls = calls.filter((c) => c.url.endsWith('/v1/bot/sendMessage'))
    assert.ok(sendCalls.length >= 1, 'Expected BotSupervisor to reply to /help received over WuKong WS')
    assert.match(JSON.parse(sendCalls[0].body).payload.content, /\/help/)

    await supervisor.stop()
    await new Promise((r) => wss.close(r))
  })

  it('options().policies reads DSH permissionPresets.names getter and maps legacy permission "default"', async () => {
    const dir = makeTempDir()
    const vault = makeMemoryVault()
    const { fetchImpl, calls } = makeFakeFetch()
    const appliedPerms = []
    const permSvc = {
      get names() { return ['workspace-write', 'danger-full-access'] },
      defaultPreset: 'workspace-write',
      optionOf: (name) => ({ value: name, name: name === 'workspace-write' ? 'Workspace Write' : 'Full Access' }),
      set: (_session, name) => {
        if (name === 'default') throw new Error('permission: unknown preset "default"')
        appliedPerms.push(name)
      },
      current: () => 'workspace-write',
    }
    const ctx = makeMockCtx(dir, { services: { credentials: vault, permissionPresets: permSvc } })
    const registryDb = new RegistryDb(join(dir, 'registry.sqlite'))
    const registry = new AccountRegistryService({ registry: registryDb, ctx, credentials: vault, fetchImpl, defaultCwd: dir })

    const opts = await registry.options()
    assert.deepEqual(opts.policies.map((p) => [p.id, p.label]), [
      ['text-only', '仅文字（无工具）'],
      ['workspace-write', 'Workspace Write'],
      ['danger-full-access', 'Full Access'],
    ])

    const created = await registry.createAccount({
      revision: registry.accountRevision(),
      account: { label: 'Safe Default Bot', token: 'bf_safe_default_perm_1234', cwd: dir },
    })
    assert.equal(created.account.permission, 'text-only')

    // DshHost with legacy saved permission: 'default' must NOT call permSvc.set(session, 'default').
    const { DshHost } = await import('../src/infra/dsh/index.ts')
    const host = new DshHost(
      {
        ...ctx,
        on: () => () => {},
        agents: {
          get: () => undefined,
          create: async ({ setup }) => {
            const fakeAgent = {
              id: 's1',
              session: { id: 's1', seq: 0, header: { cwd: dir } },
              status: 'idle',
              whenIdle: async () => {},
              followup: () => {},
            }
            await setup({ get: (k) => (k === 'tools' ? { guard: () => () => {} } : undefined) }, fakeAgent)
            throw new Error('stop_after_setup')
          },
        },
      },
      dir,
      30_000,
      { permission: 'default' },
    )
    await assert.rejects(() => host.run({ session_id: 's1', created: false }, 'hi', () => {}, new AbortController().signal, undefined, undefined, 30_000, true))
    assert.deepEqual(appliedPerms, ['workspace-write'])

    registryDb.close()
  })

  it('TurnRunner recovers from session_missing by rotating to a fresh session and retrying once', async () => {
    const dir = makeTempDir()
    const reg = new RegistryDb(join(dir, 'registry.sqlite'))
    const vault = makeMemoryVault()
    const { fetchImpl, calls } = makeFakeFetch()
    const ctx = makeMockCtx(dir, { services: { credentials: vault } })
    const registry = new AccountRegistryService({ registry: reg, ctx, credentials: vault, fetchImpl, defaultCwd: dir })
    const entry = await registry.createAccount({
      revision: registry.accountRevision(),
      account: { label: 'Rotate Bot', token: 'bf_rotate_session_1234', cwd: dir },
    })

    const store = new RuntimeDb(join(dir, 'runtime.sqlite'), entry.account.botUid)
    const api = new OctoClient({ apiBase: 'https://im.deepminer.com.cn/api', token: 'bf_rotate_session_1234', fetchImpl })
    const channelApi = new ChannelApi({
      request: (p, b, s, o) => api.requestRaw(p, b, s, o),
      config: { botUid: entry.account.botUid, spaceId: entry.account.spaceId, botKind: 'user' },
    })
    const telemetry = new AccountTelemetry()

    const seenSessions = []
    const runner = new TurnRunner({
      accountId: entry.account.id,
      getAccount: () => entry.account,
      getBotConfig: () => ({
        botUid: entry.account.botUid,
        spaceId: entry.account.spaceId,
        botKind: 'user',
        ownerUid: 'owner_1',
        transport: 'websocket',
        senderPolicy: 'octo',
        channelPolicy: 'joined',
        mentionPolicy: 'octo',
        allowFiles: true,
        dmCommands: 'safe',
        groupCommands: 'safe',
        allowed: new Set(),
        groups: new Set(),
        threads: new Set(),
      }),
      getApiBase: () => 'https://im.deepminer.com.cn/api',
      getToken: () => 'bf_rotate_session_1234',
      store,
      api,
      channelApi,
      dsh: {
        run: async (sess, _text, onCreated) => {
          seenSessions.push(sess.session_id)
          if (seenSessions.length === 1) throw new Error('session_missing')
          await onCreated()
          return 'recovered reply'
        },
        compactSession: async () => ({ ok: true }),
      },
      telemetry,
    })

    store.addJob('msg_rot_1', {
      messageId: 'msg_rot_1',
      sender: 'owner_1',
      text: 'hello after missing',
      channelType: 1,
      channelId: 'owner_1',
      ambient: false,
      metadata: {},
    }, Date.now())
    const job = store.getJob(1)
    await runner.execute(job, new AbortController().signal)

    assert.equal(seenSessions.length, 2)
    assert.notEqual(seenSessions[0], seenSessions[1])
    const updated = store.getJob(1)
    assert.equal(updated.state, 'sent')
    assert.equal(updated.session_id, seenSessions[1])
    assert.ok(calls.some((c) => c.url.endsWith('/v1/bot/sendMessage') && c.body?.includes('recovered reply')))

    store.close()
    reg.close()
  })

  it('BotSupervisor resolves ownerUid via api.identify() and admits owner /new and /help commands', async () => {
    const { WebSocketServer } = await import('ws')
    const { createCipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync } = await import('node:crypto')
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise((r) => wss.once('listening', r))
    const { port } = wss.address()

    const writeVarint = (n) => {
      const out = []
      let v = n
      do {
        let b = v & 0x7f
        v >>>= 7
        if (v) b |= 0x80
        out.push(b)
      } while (v)
      return Buffer.from(out)
    }
    const writeU16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16BE(v); return b }
    const writeU32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0); return b }
    const writeU64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(v)); return b }
    const writeStr = (v) => { const d = Buffer.from(v, 'utf8'); return Buffer.concat([writeU16(d.length), d]) }
    const encodeWukongFrame = (type, body, flags = 0) => Buffer.concat([Buffer.from([(type << 4) | flags]), writeVarint(body.length), body])

    wss.on('connection', (socket) => {
      socket.once('message', (raw) => {
        const buf = Buffer.from(raw)
        let o = 1
        while (buf[o++] & 0x80) {}
        o += 2
        const skipStr = () => { const len = buf.readUInt16BE(o); o += 2; const s = buf.subarray(o, o + len).toString('utf8'); o += len; return s }
        skipStr(); skipStr(); skipStr(); o += 8
        const clientPubB64 = skipStr()
        const serverKeys = generateKeyPairSync('x25519')
        const serverPubRaw = serverKeys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')
        const salt = '0123456789abcdef'
        const clientKey = createPublicKey({
          format: 'der',
          type: 'spki',
          key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), Buffer.from(clientPubB64, 'base64')]),
        })
        const secret = diffieHellman({ privateKey: serverKeys.privateKey, publicKey: clientKey }).toString('base64')
        const aesKey = Buffer.from(createHash('md5').update(secret).digest('hex').slice(0, 16))
        const iv = Buffer.from(salt).subarray(0, 16)
        const connack = Buffer.concat([Buffer.from([4]), writeU64(1n), Buffer.from([1]), writeStr(serverPubRaw), writeStr(salt), writeU64(0n)])
        socket.send(encodeWukongFrame(2, connack, 1))

        const encrypt = (v) => {
          const c = createCipheriv('aes-128-cbc', aesKey, iv)
          return Buffer.concat([c.update(v, 'utf8'), c.final()]).toString('base64')
        }
        const sendText = (messageId, messageSeq, clientNo, text) => {
          const ts = Math.floor(Date.now() / 1000)
          const fromUid = 'owner_1'
          const channelId = 'owner_1'
          const channelType = 1
          const payload = encrypt(JSON.stringify({ type: 1, content: text }))
          const msgKey = createHash('md5').update(encrypt(`${messageId}${messageSeq}${clientNo}${ts}${fromUid}${channelId}${channelType}${payload}`)).digest('hex')
          const recvBody = Buffer.concat([
            Buffer.from([0]),
            writeStr(msgKey),
            writeStr(fromUid),
            writeStr(channelId),
            Buffer.from([channelType]),
            writeU32(0),
            writeStr(clientNo),
            writeU64(messageId),
            writeU32(messageSeq),
            writeU32(ts),
            Buffer.from(payload),
          ])
          socket.send(encodeWukongFrame(5, recvBody))
        }
        sendText(9007199254742001n, 1, 'c_new_1', '/new')
        sendText(9007199254742002n, 2, 'c_help_2', '/help')
      })
    })

    const dataDir = makeTempDir()
    const vault = makeMemoryVault()
    const { fetchImpl, calls } = makeFakeFetch()
    const ctx = makeMockCtx(dataDir, { services: { credentials: vault } })

    const supervisor = new BotSupervisor({
      dataDir,
      ctx,
      credentials: vault,
      fetchImpl: async (url, init = {}) => {
        if (String(url).endsWith('/v1/bot/register')) {
          return new Response(JSON.stringify({
            robot_id: 'bot_user_1',
            im_token: 'im_tok_owner',
            ws_url: `ws://127.0.0.1:${port}`,
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return fetchImpl(url, init)
      },
      disableRealtime: false,
      createDshHost: () => makeFakeDsh(),
    })

    await supervisor.createAccount({
      revision: supervisor.registry.getServerConfig().revision,
      account: { label: 'Owner Cmd Bot', token: 'bf_ws_owner_cmd_1234', cwd: dataDir, senderPolicy: 'octo', dmCommands: 'safe' },
    })
    await supervisor.start()

    const deadline = Date.now() + 2500
    while (Date.now() < deadline && calls.filter((c) => c.url.endsWith('/v1/bot/sendMessage')).length < 2) {
      await new Promise((r) => setTimeout(r, 25))
    }

    const sendBodies = calls.filter((c) => c.url.endsWith('/v1/bot/sendMessage')).map((c) => JSON.parse(c.body).payload.content)
    assert.ok(sendBodies.some((t) => t.includes('全新的干净会话')), `Expected /new reply, got: ${JSON.stringify(sendBodies)}`)
    assert.ok(sendBodies.some((t) => t.includes('/help')), `Expected /help reply, got: ${JSON.stringify(sendBodies)}`)

    await supervisor.stop()
    await new Promise((r) => wss.close(r))
  })

  it('options() iterates llm.listProviders() + listModels(provider) and prefers agentPresets.list()', async () => {
    const dir = makeTempDir()
    const vault = makeMemoryVault()
    const { fetchImpl, calls } = makeFakeFetch()
    const llm = {
      listProviders: () => [{ id: 'zai-coding-cn' }, { id: 'broken-provider' }, { id: 'deepseek' }],
      listModels: async (provider) => {
        if (provider === 'broken-provider') throw new Error('provider_down')
        if (provider === 'zai-coding-cn') {
          return [
            { provider: 'zai-coding-cn', id: 'glm-5.3-flash', name: 'GLM 5.3 Flash' },
            { provider: 'zai-coding-cn', id: 'glm-5.3-flash', name: 'GLM 5.3 Flash dup' },
          ]
        }
        return [{ provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek Chat' }]
      },
    }
    const ctx = makeMockCtx(dir, {
      services: { credentials: vault, llm },
      extra: {
        agentPresets: {
          defaultId: 'standard',
          mount: async () => {},
          list: async () => [
            { id: 'standard', name: 'Standard' },
            { id: 'minimal', name: 'Minimal' },
            { id: 'octo-text', name: 'Legacy' },
          ],
        },
      },
    })
    const registryDb = new RegistryDb(join(dir, 'registry.sqlite'))
    const registry = new AccountRegistryService({ registry: registryDb, ctx, credentials: vault, fetchImpl, defaultCwd: dir })

    const opts = await registry.options()
    assert.deepEqual(opts.models.map((m) => `${m.provider}/${m.model}`), [
      'zai-coding-cn/glm-5.3-flash',
      'deepseek/deepseek-chat',
    ])
    assert.deepEqual(opts.agentPresets, [
      { id: 'standard', label: 'Standard', isDefault: true },
      { id: 'minimal', label: 'Minimal', isDefault: false },
    ])

    registryDb.close()
  })

  it('RuntimeDb.requeueReviewJob allows session_open_failed with cause when unexecuted, refuses executed/ambiguous issues', () => {
    const dir = makeTempDir()
    const store = new RuntimeDb(join(dir, 'runtime.sqlite'), 'bot_rq_test')

    store.addJob('m1', { messageId: 'm1', sender: 'u1', text: 'hi', channelType: 1, channelId: 'u1', ambient: false }, 1000)
    store.reviewJob(1, 'session_open_failed: session "session-abc" already exists')

    store.addJob('m2', { messageId: 'm2', sender: 'u1', text: 'hi', channelType: 1, channelId: 'u1', ambient: false }, 1001)
    store.reviewJob(2, 'send_unconfirmed: timeout')

    store.addJob('m3', { messageId: 'm3', sender: 'u1', text: 'hi', channelType: 1, channelId: 'u1', ambient: false }, 1002)
    store.reviewJob(3, 'session_turn_failed: unknown error')

    const list = store.listReviewJobs()
    const bySeq = new Map(list.map((r) => [r.seq, r]))
    assert.equal(bySeq.get(1).canRequeue, true)
    assert.equal(bySeq.get(2).canRequeue, false)
    assert.equal(bySeq.get(3).canRequeue, false)

    assert.equal(store.requeueReviewJob(1).ok, true)
    assert.equal(store.getJob(1).state, 'queued')
    assert.equal(store.requeueReviewJob(2).ok, false)
    assert.equal(store.requeueReviewJob(3).ok, false)

    store.close()
  })

  it('BotSupervisor.disposeReview(requeue) wakes LaneScheduler and executes the job immediately', async () => {
    const dataDir = makeTempDir()
    const vault = makeMemoryVault()
    const { fetchImpl, calls } = makeFakeFetch()
    const ctx = makeMockCtx(dataDir, { services: { credentials: vault } })

    const supervisor = new BotSupervisor({
      dataDir,
      ctx,
      credentials: vault,
      fetchImpl,
      disableRealtime: true,
      createDshHost: () => ({
        run: async (_sess, _text, onCreated) => {
          await onCreated()
          return 'requeued reply ok'
        },
        compactSession: async () => ({ ok: true }),
      }),
    })

    const { account } = await supervisor.createAccount({
      revision: supervisor.registry.getServerConfig().revision,
      account: { label: 'Wake Bot', token: 'bf_wake_requeue_123456', cwd: dataDir },
    })
    await supervisor.start()

    const store = supervisor.getRuntime(account.id).store
    store.addJob('m_wake_1', {
      messageId: 'm_wake_1',
      sender: 'owner_1',
      text: 'run me after requeue',
      channelType: 1,
      channelId: 'owner_1',
      ambient: false,
    }, Date.now())
    store.reviewJob(1, 'session_open_failed: session "s1" already exists')

    const res = supervisor.disposeReview(account.id, 1, 'requeue')
    assert.equal(res.ok, true)

    const deadline = Date.now() + 2500
    while (Date.now() < deadline && store.getJob(1)?.state !== 'sent') {
      await new Promise((r) => setTimeout(r, 25))
    }
    const finalJob = store.getJob(1)
    assert.equal(finalJob.state, 'sent')
    assert.ok(finalJob.result_id)
    assert.ok(calls.some((c) => c.url.endsWith('/v1/bot/sendMessage') && c.body?.includes('requeued reply ok')))

    await supervisor.stop()
  })

  it('options() resolves reasoningEfforts via llm.resolveModelInfo and persists progressDetail', async () => {
    const dir = makeTempDir()
    const vault = makeMemoryVault()
    const { fetchImpl } = makeFakeFetch()
    const llm = {
      listProviders: () => [{ id: 'zai-coding-cn' }],
      listModels: async () => [{ provider: 'zai-coding-cn', id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' }],
      resolveModelInfo: async (provider, model) => {
        if (provider === 'zai-coding-cn' && model === 'glm-5.3-flash') {
          return {
            reasoning: {
              efforts: [
                { id: 'low', name: 'Low' },
                { id: 'medium', name: 'Medium' },
                { id: 'high', name: 'High' },
                { id: 'max', name: 'Max' },
              ],
              defaultEffort: 'medium',
            },
          }
        }
        return undefined
      },
    }
    const ctx = makeMockCtx(dir, { services: { credentials: vault, llm } })
    const registryDb = new RegistryDb(join(dir, 'registry.sqlite'))
    const registry = new AccountRegistryService({ registry: registryDb, ctx, credentials: vault, fetchImpl, defaultCwd: dir })

    const opts = await registry.options()
    assert.deepEqual(opts.models[0].reasoningEfforts, ['low', 'medium', 'high', 'max'])

    const created = await registry.createAccount({
      revision: registry.accountRevision(),
      account: { label: 'Rich Card Bot', token: 'bf_rich_progress_1234', cwd: dir, progressDetail: 'standard' },
    })
    assert.equal(created.account.progressDetail, 'standard')

    const updated = registry.saveAccountRules(created.account.id, {
      revision: created.revision,
      settings: { progressDetail: 'detailed' },
    })
    assert.equal(updated.account.progressDetail, 'detailed')

    const summary = registry.toAccountSummary(updated, 'online')
    assert.equal(summary.progressDetail, 'detailed')
    assert.equal(summary.config.progressDetail, 'detailed')

    registryDb.close()
  })

  it('nativeSessionRemoved keeps persisted sessions and backfillSentSessions restores overview conversations with state', async () => {
    const dataDir = makeTempDir()
    const vault = makeMemoryVault()
    const { fetchImpl } = makeFakeFetch()
    const ctx = makeMockCtx(dataDir, { services: { credentials: vault } })

    let existsResult = true
    const supervisor = new BotSupervisor({
      dataDir,
      ctx,
      credentials: vault,
      fetchImpl,
      disableRealtime: true,
      createDshHost: () => ({
        exists: async () => existsResult,
        run: async (_s, _t, onCreated) => { await onCreated(); return 'ok' },
        compactSession: async () => ({ ok: true }),
      }),
    })

    const { account } = await supervisor.createAccount({
      revision: supervisor.registry.getServerConfig().revision,
      account: { label: 'Persist Bot', token: 'bf_persist_conv_1234', cwd: dataDir },
    })
    await supervisor.start()

    const store = supervisor.getRuntime(account.id).store
    const j1 = store.addJob('m_p1', { messageId: 'm_p1', sender: 'owner_1', text: 'hi', channelType: 1, channelId: 'owner_1', ambient: false }, 1000)
    store.markJobRunning(j1.seq, 'session-backfill-1')
    store.markJobSent(j1.seq, 'rec_1')

    // Backfill restores the forgotten sent session cleanly with real state!
    assert.equal(store.backfillSentSessions(), 1)
    assert.equal(store.hasSession('session-backfill-1'), true)

    const ov = supervisor.overview()
    const conv = ov.conversations.find((c) => c.id === 'session-backfill-1')
    assert.ok(conv)
    assert.equal(conv.state, 'sent')

    // exists === true -> MUST NOT forget session on api-session/removed!
    await supervisor.nativeSessionRemoved('session-backfill-1')
    assert.equal(store.hasSession('session-backfill-1'), true)

    // exists === undefined -> MUST NOT forget session!
    existsResult = undefined
    await supervisor.nativeSessionRemoved('session-backfill-1')
    assert.equal(store.hasSession('session-backfill-1'), true)

    // exists === false -> forgets session!
    existsResult = false
    await supervisor.nativeSessionRemoved('session-backfill-1')
    assert.equal(store.hasSession('session-backfill-1'), false)

    await supervisor.stop()
  })

  it('TurnRunner wires taskContext, authorCard, channelTools, and respects toolScope', async () => {
    const dir = makeTempDir()
    const reg = new RegistryDb(join(dir, 'registry.sqlite'))
    const vault = makeMemoryVault()
    const { fetchImpl } = makeFakeFetch()
    const ctx = makeMockCtx(dir, { services: { credentials: vault } })
    const registry = new AccountRegistryService({ registry: reg, ctx, credentials: vault, fetchImpl, defaultCwd: dir })
    const entry = await registry.createAccount({
      revision: registry.accountRevision(),
      account: { label: 'Tools Bot', token: 'bf_tools_wire_1234', cwd: dir, permission: 'workspace-write', toolScope: 'owner' },
    })

    const store = new RuntimeDb(join(dir, 'runtime.sqlite'), entry.account.botUid)
    const api = new OctoClient({ apiBase: 'https://im.deepminer.com.cn/api', token: 'bf_tools_wire_1234', fetchImpl })
    const channelApi = new ChannelApi({
      request: (p, b, s, o) => api.requestRaw(p, b, s, o),
      config: { botUid: entry.account.botUid, spaceId: entry.account.spaceId, botKind: 'user', ownerUid: 'owner_1' },
    })
    const telemetry = new AccountTelemetry()

    const captured = []
    const runner = new TurnRunner({
      accountId: entry.account.id,
      getAccount: () => entry.account,
      getBotConfig: () => ({
        botUid: entry.account.botUid,
        spaceId: entry.account.spaceId,
        botKind: 'user',
        ownerUid: 'owner_1',
        transport: 'websocket',
        senderPolicy: 'octo',
        channelPolicy: 'joined',
        mentionPolicy: 'octo',
        allowFiles: true,
        dmCommands: 'safe',
        groupCommands: 'safe',
        allowed: new Set(),
        groups: new Set(),
        threads: new Set(),
      }),
      getApiBase: () => 'https://im.deepminer.com.cn/api',
      getToken: () => 'bf_tools_wire_1234',
      store,
      api,
      channelApi,
      dsh: {
        run: async (_s, _t, onCreated, _sig, _r, _st, _to, toolsAllowed, extras) => {
          captured.push({ toolsAllowed, taskContext: extras.taskContext, authorCard: extras.authorCard, hasChannelTools: Boolean(extras.channelTools?.specs?.length), hasApproval: Boolean(extras.approval) })
          await onCreated()
          return 'ok'
        },
        compactSession: async () => ({ ok: true }),
      },
      telemetry,
    })

    const jOwner = store.addJob('m_t1', { messageId: 'm_t1', sender: 'owner_1', text: 'do work', channelType: 1, channelId: 'owner_1', ambient: false }, 1000)
    await runner.execute(store.getJob(jOwner.seq), new AbortController().signal)
    const jOther = store.addJob('m_t2', { messageId: 'm_t2', sender: 'other_2', text: 'do work', channelType: 1, channelId: 'other_2', ambient: false }, 1001)
    await runner.execute(store.getJob(jOther.seq), new AbortController().signal)

    assert.equal(captured[0].toolsAllowed, true)
    assert.equal(captured[0].taskContext, true)
    assert.notEqual(captured[0].authorCard, true)
    assert.equal(captured[0].hasChannelTools, true)
    assert.equal(captured[0].hasApproval, true)
    assert.equal(captured[1].toolsAllowed, false)
    assert.equal(captured[1].hasApproval, false)

    store.close()
    reg.close()
  })

  it('TurnRunner unwraps accidental bare JSON card reply before sending to IM', async () => {
    const dir = makeTempDir()
    const reg = new RegistryDb(join(dir, 'registry.sqlite'))
    const vault = makeMemoryVault()
    const sentTexts = []
    const { fetchImpl } = makeFakeFetch({
      onSendMessage: (body) => {
        if (body?.payload?.type === 1 && typeof body.payload.content === 'string') {
          sentTexts.push(body.payload.content)
        }
      },
    })
    const ctx = makeMockCtx(dir, { services: { credentials: vault } })
    const registry = new AccountRegistryService({ registry: reg, ctx, credentials: vault, fetchImpl, defaultCwd: dir })
    const entry = await registry.createAccount({
      revision: registry.accountRevision(),
      account: { label: 'Unwrap Bot', token: 'bf_unwrap_123456', cwd: dir, permission: 'workspace-write', toolScope: 'owner' },
    })
    const store = new RuntimeDb(join(dir, 'runtime.sqlite'), entry.account.botUid)
    const api = new OctoClient({ apiBase: 'https://im.deepminer.com.cn/api', token: 'bf_unwrap_123456', fetchImpl })
    const channelApi = new ChannelApi({
      request: (p, b, s, o) => api.requestRaw(p, b, s, o),
      config: { botUid: entry.account.botUid, spaceId: entry.account.spaceId, botKind: 'user', ownerUid: 'owner_1' },
    })
    const runner = new TurnRunner({
      accountId: entry.account.id,
      getAccount: () => entry.account,
      getBotConfig: () => ({
        botUid: entry.account.botUid,
        spaceId: entry.account.spaceId,
        botKind: 'user',
        ownerUid: 'owner_1',
        transport: 'websocket',
        senderPolicy: 'octo',
        channelPolicy: 'joined',
        mentionPolicy: 'octo',
        allowFiles: true,
        dmCommands: 'safe',
        groupCommands: 'safe',
        allowed: new Set(),
        groups: new Set(),
        threads: new Set(),
      }),
      getApiBase: () => 'https://im.deepminer.com.cn/api',
      getToken: () => 'bf_unwrap_123456',
      store,
      api,
      channelApi,
      dsh: {
        run: async (_s, _t, onCreated) => {
          await onCreated()
          return '{"title":"随机 MD 已发","text":"文件已发送在下方。"}'
        },
        compactSession: async () => ({ ok: true }),
      },
      telemetry: new AccountTelemetry(),
    })

    const origSend = api.send.bind(api)
    api.send = async (channelId, text, ...rest) => {
      sentTexts.push(text)
      return origSend(channelId, text, ...rest)
    }

    const job = store.addJob('m_unwrap', { messageId: 'm_unwrap', sender: 'owner_1', text: 'send file', channelType: 1, channelId: 'owner_1', ambient: false }, 1000)
    await runner.execute(store.getJob(job.seq), new AbortController().signal)

    assert.equal(sentTexts.length, 1)
    assert.equal(sentTexts[0].includes('{"title"'), false)
    assert.ok(sentTexts[0].includes('**随机 MD 已发**'))
    assert.ok(sentTexts[0].includes('文件已发送在下方。'))

    store.close()
    reg.close()
  })

  it('TurnRunner answers in-flight interactive question via both card_action callback and direct text reply', async () => {
    const dir = makeTempDir()
    const reg = new RegistryDb(join(dir, 'registry.sqlite'))
    const vault = makeMemoryVault()
    const { fetchImpl } = makeFakeFetch()
    const ctx = makeMockCtx(dir, { services: { credentials: vault } })
    const registry = new AccountRegistryService({ registry: reg, ctx, credentials: vault, fetchImpl, defaultCwd: dir })
    const entry = await registry.createAccount({
      revision: registry.accountRevision(),
      account: { label: 'Card Bot', token: 'bf_card_cb_12345', cwd: dir, permission: 'workspace-write', toolScope: 'owner' },
    })
    const store = new RuntimeDb(join(dir, 'runtime.sqlite'), entry.account.botUid)
    const api = new OctoClient({ apiBase: 'https://im.deepminer.com.cn/api', token: 'bf_card_cb_12345', fetchImpl })

    const sentFrames = []
    api.cardProfile = async () => ({
      enabled: true,
      card_version: '1.5',
      profiles: ['octo/v1', 'octo/interaction-v1'],
      config: { card_enabled: true, display_enabled: true, interaction_enabled: true },
      elements: ['TextBlock'],
      inputs: ['Input.ChoiceSet', 'Input.Text'],
      limits: { max_nodes: 20, max_payload_bytes: 12000, max_inputs_bytes: 8000 },
    })
    api.progressCard = async (_route, frame) => {
      sentFrames.push(frame)
      return String(1000 + sentFrames.length)
    }
    api.editProgress = async () => {}

    const channelApi = new ChannelApi({
      request: (p, b, s, o) => api.requestRaw(p, b, s, o),
      config: { botUid: entry.account.botUid, spaceId: entry.account.spaceId, botKind: 'user', ownerUid: 'owner_1' },
    })
    const answersCaptured = []
    let opened = 0
    let closed = 0
    const runner = new TurnRunner({
      accountId: entry.account.id,
      getAccount: () => entry.account,
      getBotConfig: () => ({
        botUid: entry.account.botUid,
        spaceId: entry.account.spaceId,
        botKind: 'user',
        ownerUid: 'owner_1',
        transport: 'websocket',
        senderPolicy: 'octo',
        channelPolicy: 'joined',
        mentionPolicy: 'octo',
        allowFiles: true,
        dmCommands: 'safe',
        groupCommands: 'safe',
        allowed: new Set(),
        groups: new Set(),
        threads: new Set(),
      }),
      getApiBase: () => 'https://im.deepminer.com.cn/api',
      getToken: () => 'bf_card_cb_12345',
      store,
      api,
      channelApi,
      onCardOpened: () => { opened += 1 },
      onCardClosed: () => { closed += 1 },
      dsh: {
        run: async (_s, _t, onCreated, sig, _r, _st, _to, _tools, extras) => {
          await onCreated()
          const res = await extras.onQuestion(
            [{ id: 'q1', question: '写入方案?', options: [{ label: '按草案' }, { label: '只改公告' }] }],
            sig,
          )
          answersCaptured.push(res.answers[0])
          return '已按选择完成'
        },
        compactSession: async () => ({ ok: true }),
      },
      telemetry: new AccountTelemetry(),
    })

    // 1. Answer via interactive card_action callback
    const job1 = store.addJob('m_card1', { messageId: 'm_card1', sender: 'owner_1', text: 'modify rules', channelType: 1, channelId: 'owner_1', ambient: false }, 1000)
    const run1 = runner.execute(store.getJob(job1.seq), new AbortController().signal)
    await new Promise((r) => setTimeout(r, 40))
    const qFrame = sentFrames.find((f) => f.profile === 'octo/interaction-v1')
    assert.ok(qFrame, 'must send interactive question card')
    const nonce = qFrame.card.actions[0].data.dsh_card_nonce
    const msgId = runner.questions.current.binding.messageId
    const handled = await runner.handleCardEvent({
      event_id: '777',
      event_type: 'card_action',
      event_data: {
        message_id: msgId,
        channel_id: 'owner_1',
        channel_type: 1,
        action_id: 'answer',
        operator_uid: 'owner_1',
        space_id: entry.account.spaceId,
        inputs: { selection: 'q1', custom: '再加置顶' },
        data: { dsh_card_nonce: nonce },
      },
    })
    assert.equal(handled, true)
    await run1
    assert.deepEqual(answersCaptured[0], { id: 'q1', selected: ['按草案'], custom: '再加置顶' })

    // 2. Answer via plain-text reply interception (does NOT enqueue a second job)
    const job2 = store.addJob('m_card2', { messageId: 'm_card2', sender: 'owner_1', text: 'modify rules 2', channelType: 1, channelId: 'owner_1', ambient: false }, 2000)
    const run2 = runner.execute(store.getJob(job2.seq), new AbortController().signal)
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(runner.tryAnswerQuestionText({ sender: 'owner_1', channelId: 'owner_1', channelType: 1, text: '2' }), true)
    await run2
    assert.deepEqual(answersCaptured[1], { id: 'q1', selected: ['只改公告'] })
    assert.ok(opened >= 2 && closed >= 2)

    store.close()
    reg.close()
  })
})
