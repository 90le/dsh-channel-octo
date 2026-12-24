import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '../src/config.js'
import { Store } from '../src/store.js'
import { DshHost } from '../src/dsh.js'
import { Worker, CLOSE_DEADLINE_MS } from '../src/worker.js'
import { Accounts } from '../src/accounts.js'

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'octo-v1-int-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function withTempDirAsync(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'octo-v1-int-'))
  try {
    return await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('resolveConfig accepts autoTranscribeVoice, channelOverrides, and proactiveRoutes', () => {
  withTempDir(dir => {
    const cwd = dir
    const stateDir = join(dir, 'state')
    const base = {
      apiBase: 'https://im.deepminer.com.cn/api',
      botUid: 'bot_1',
      spaceId: 'space_1',
      allowedUids: ['user_1'],
      cwd,
      stateDir,
    }
    const env = { DSH_OCTO_BOT_TOKEN: 'bf_test_token_123456' }

    const defaults = resolveConfig(base, env)
    assert.equal(defaults.autoTranscribeVoice, false)
    assert.deepEqual(defaults.channelOverrides, {})
    assert.deepEqual(defaults.proactiveRoutes, [])

    const custom = resolveConfig({
      ...base,
      autoTranscribeVoice: true,
      channelOverrides: {
        grp_1: { provider: 'openai', model: 'gpt-4o', autoTranscribeVoice: true },
      },
      proactiveRoutes: [{ channel_type: 2, channel_id: 'grp_1' }],
    }, env)
    assert.equal(custom.autoTranscribeVoice, true)
    assert.equal(custom.channelOverrides.grp_1.model, 'gpt-4o')
    assert.equal(custom.proactiveRoutes.length, 1)

    assert.throws(() => resolveConfig({ ...base, autoTranscribeVoice: 'yes' }, env), /invalid_auto_transcribe_voice/)
    assert.throws(() => resolveConfig({ ...base, proactiveRoutes: 'bad' }, env), /invalid_proactive_routes/)
    assert.throws(() => resolveConfig({
      ...base,
      channelOverrides: { grp_1: { toolScope: 'admitted' } },
    }, env), /channel_override_privilege_escalation/)
  })
})

test('Store seeds schema_version and persists review queue, channel overrides, and proactive routes', () => {
  withTempDir(dir => {
    const store = new Store(join(dir, 'state'), 'test-identity')
    try {
      assert.equal(store.schemaVersion(), '1.0.0')

      // Channel overrides persistence
      store.setChannelOverride('grp_1', { provider: 'anthropic', model: 'claude-sonnet-4' })
      assert.equal(store.getChannelOverride('grp_1').override.model, 'claude-sonnet-4')
      assert.deepEqual(store.listChannelOverrides().grp_1, { provider: 'anthropic', model: 'claude-sonnet-4' })
      assert.equal(store.deleteChannelOverride('grp_1'), true)
      assert.equal(store.getChannelOverride('grp_1'), null)

      // Proactive routes persistence
      store.upsertProactiveRoute({ channel_type: 2, channel_id: 'grp_1', label: 'Alerts', enabled: true })
      const routes = store.listProactiveRoutes()
      assert.equal(routes.length, 1)
      assert.equal(routes[0].routeId, '2:grp_1')
      assert.equal(routes[0].label, 'Alerts')
      assert.equal(store.deleteProactiveRoute('2:grp_1'), true)
      assert.equal(store.listProactiveRoutes().length, 0)

      // Review queue delegation
      store.add('evt_1', { messageId: '1001', sender: 'user_1', text: 'secret sk-1234567890abcdef', channelType: 1, channelId: 'user_1' })
      const row = store.db.prepare("SELECT seq FROM jobs WHERE message_id='1001'").get()
      store.review(row.seq, 'never_started')
      const reviews = store.listReviewJobs()
      assert.equal(reviews.length, 1)
      assert.equal(reviews[0].requeue_eligible, true)
      assert.ok(!reviews[0].preview.includes('sk-1234567890abcdef'))
      assert.equal(store.requeueReviewJob(row.seq).ok, true)

      store.review(row.seq, 'never_started')
      assert.equal(store.dismissReviewJob(row.seq).ok, true)
      assert.equal(store.listReviewJobs().length, 0)
    } finally {
      store.close()
    }
  })
})

test('Worker live command handlers: /status, /rules, /tools, /model', async () => {
  await withTempDirAsync(async dir => {
    const store = new Store(join(dir, 'state'), 'test-bot')
    try {
      const sent = []
      const config = {
        botUid: 'bot_1',
        spaceId: 'space_1',
        ownerUid: 'owner_1',
        allowed: new Set(['owner_1', 'user_2']),
        groups: new Set(['grp_1']),
        threads: new Set(),
        senderPolicy: 'allowlist',
        channelPolicy: 'allowlist',
        transport: 'websocket',
        cwd: dir,
        toolPermission: 'standard',
        toolScope: 'owner',
        dmCommands: 'safe',
        groupCommands: 'safe',
        allowFiles: true,
        progress: 'auto',
        progressExpansion: 'collapsed',
        threadRuleMode: 'inherit-group',
        provider: 'default-p',
        model: 'default-m',
        agentPreset: 'octo-text',
        idleMinutes: 0,
        timeoutMs: 30_000,
        channelOverrides: {},
      }
      const api = {
        channel: {
          available: () => true,
        },
        async send(channelId, text) {
          sent.push({ channelId, text })
          return '9001'
        },
        async allowsMessage() { return true },
        async rules(type, address, mode) {
          return mode === 'inherit-group'
            ? [
                { kind: 'group', version: 2, status: 'present', markdown: '# Group Rules' },
                { kind: 'thread', version: 1, status: 'present', markdown: '# Thread Rules' },
              ]
            : [{ kind: 'group', version: 2, status: 'present', markdown: '# Group Rules' }]
        },
      }
      const host = {
        ctx: {
          get(name) {
            if (name === 'llm') {
              return {
                async listModels(provider) {
                  if (provider === 'openai') return [{ id: 'gpt-4o' }]
                  return []
                },
              }
            }
            if (name === 'agentPresets') {
              return {
                async compositionInventory() {
                  return [{ id: 'octo-text' }, { id: 'coder' }]
                },
              }
            }
            return undefined
          },
        },
        modelSelection(ov) {
          return { provider: ov?.provider || config.provider, model: ov?.model || config.model }
        },
      }
      const worker = new Worker({ api, store, host, config, log() {} })
      const signal = new AbortController().signal

      const runCmd = async (msgId, command, commandArg, extra = {}) => {
        store.add('evt_' + msgId, {
          messageId: String(msgId),
          sender: extra.sender ?? 'owner_1',
          text: '/' + command + (commandArg ? ' ' + commandArg : ''),
          channelType: extra.channelType ?? 1,
          channelId: extra.channelId ?? (extra.sender ?? 'owner_1'),
          command,
          ...(commandArg !== undefined && { commandArg }),
        })
        const job = store.db.prepare('SELECT * FROM jobs WHERE message_id=?').get(String(msgId))
        await worker.process(job, signal)
        return sent.at(-1)?.text ?? ''
      }

      // /status
      const statusReply = await runCmd(101, 'status')
      assert.match(statusReply, /bot_1/)
      assert.match(statusReply, /websocket/)
      assert.match(statusReply, /default-p\/default-m/)

      // /rules (inherited in group/thread with inherit-group)
      const rulesReply = await runCmd(102, 'rules', undefined, { channelType: 2, channelId: 'grp_1' })
      assert.match(rulesReply, /inherited/)
      assert.match(rulesReply, /字节/)

      // /tools
      const toolsReply = await runCmd(103, 'tools')
      assert.match(toolsReply, /权限级别：standard/)
      assert.match(toolsReply, /toolScope.*owner/)
      assert.match(toolsReply, /已挂载工具数：/)

      // /model (show current)
      const modelShow = await runCmd(104, 'model')
      assert.match(modelShow, /default-p\/default-m/)

      // /model (valid switch by owner)
      const modelSet = await runCmd(105, 'model', 'openai/gpt-4o')
      assert.match(modelSet, /已更新当前频道模型为：openai\/gpt-4o/)
      assert.equal(store.getChannelOverride('owner_1').override.model, 'gpt-4o')

      // /model (unavailable model rejected)
      const modelMissing = await runCmd(106, 'model', 'openai/nonexistent')
      assert.match(modelMissing, /模型不可用/)

      // /model (preset switch)
      const presetSet = await runCmd(107, 'model', 'coder')
      assert.match(presetSet, /已更新当前频道预设为：coder/)
      assert.equal(store.getChannelOverride('owner_1').override.agentPreset, 'coder')
    } finally {
      store.close()
    }
  })
})

test('Worker autoTranscribeVoice opt-in transcribes audio and falls back gracefully on error', async () => {
  await withTempDirAsync(async dir => {
    const store = new Store(join(dir, 'state'), 'test-bot')
    try {
      let seenInput = ''
      let transcribeCalls = 0
      let shouldFail = false
      const baseConfig = {
        botUid: 'bot_1',
        spaceId: 'space_1',
        ownerUid: 'owner_1',
        allowed: new Set(['owner_1']),
        groups: new Set(),
        threads: new Set(),
        senderPolicy: 'allowlist',
        channelPolicy: 'allowlist',
        transport: 'websocket',
        cwd: dir,
        toolPermission: 'text-only',
        toolScope: 'private',
        allowFiles: true,
        autoTranscribeVoice: true,
        progress: 'off',
        progressExpansion: 'collapsed',
        threadRuleMode: 'thread-only',
        idleMinutes: 0,
        timeoutMs: 30_000,
        channelOverrides: {},
        apiBase: 'https://im.deepminer.com.cn/api',
        token: 'bf_test_token_123456',
        mediaDownloadOrigins: ['https://cdn.example.com'],
        fetchImpl: async () => new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'audio/ogg', 'content-length': '3' },
        }),
      }
      const api = {
        async send() { return '9002' },
        async allowsMessage() { return true },
        async transcribe() {
          transcribeCalls++
          if (shouldFail) throw new Error('stt_down')
          return { text: '你好世界', mode: 'append' }
        },
      }
      const host = {
        async exists() { return true },
        modelSelection() { return { provider: 'p', model: 'm' } },
        modelProfile() { return 'hash' },
        async run(_session, input, onCreated) {
          seenInput = input
          await onCreated()
          return 'ok'
        },
      }
      const worker = new Worker({ api, store, host, config: baseConfig, log() {} })
      const signal = new AbortController().signal

      const cfg = { ...baseConfig }
      const ch = worker.effectiveChannelConfig(cfg, 'owner_1')
      assert.equal(ch.autoTranscribeVoice, true)

      store.add('evt_v1', {
        messageId: '2001',
        sender: 'owner_1',
        text: '请总结这段语音',
        channelType: 1,
        channelId: 'owner_1',
        attachment: { kind: 'audio', url: 'https://cdn.example.com/v1.ogg', mime: 'audio/ogg', name: 'v1.ogg', size: 3 },
      })
      const job1 = store.db.prepare("SELECT * FROM jobs WHERE message_id='2001'").get()
      await worker.process(job1, signal)
      const firstInput = seenInput

      shouldFail = true
      store.add('evt_v2', {
        messageId: '2002',
        sender: 'owner_1',
        text: '失败也不阻塞',
        channelType: 1,
        channelId: 'owner_1',
        attachment: { kind: 'audio', url: 'https://cdn.example.com/v2.ogg', mime: 'audio/ogg', name: 'v2.ogg', size: 3 },
      })
      const job2 = store.db.prepare("SELECT * FROM jobs WHERE message_id='2002'").get()
      await worker.process(job2, signal)
      const text = { firstInput, secondInput: seenInput }

      assert.equal(transcribeCalls, 2)
      assert.match(text.firstInput, /语音自动转写/)
      assert.match(text.firstInput, /你好世界/)
      assert.match(text.secondInput, /失败也不阻塞/)
    } finally {
      store.close()
    }
  })
})

test('DshHost.run builds deeply frozen turnSnapshot respecting context-budget priorities', async () => {
  await withTempDirAsync(async dir => {
    let snapshot
    const ctx = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
      agentPresets: {
        async mount() {},
        composedPreset() { return 'octo-text' },
      },
      sessions: { async flush() {} },
      on() { return () => {} },
      agents: {
        get() { return undefined },
        async create({ setup, sessionId }) {
          const contexts = []
          const scoped = {
            get(name) {
              if (name === 'tools') return { restrict: () => () => {}, guard: () => () => {}, presentAs: () => () => {} }
              if (name === 'systemPrompt') return { section: () => () => {}, context: def => { contexts.push(def); return () => {} } }
              return undefined
            },
            on() { return () => {} },
          }
          const agent = {
            id: sessionId,
            ctx: scoped,
            status: 'idle',
            session: { id: sessionId, seq: 1, header: { cwd: dir } },
            whenIdle: async () => {},
            followup() {},
          }
          await setup(scoped, agent)
          return { agent, dispose: async () => {} }
        },
      },
    }
    const host = new DshHost(ctx, dir, 5000, { provider: 'p', model: 'm', permission: 'text-only' })
    const ac = new AbortController()
    // Abort immediately after snapshot is captured so we don't wait for turn/end.
    await assert.rejects(
      () => host.run(
        { session_id: 's1', created: 0 },
        'hello',
        async () => {},
        ac.signal,
        [{ kind: 'group', version: 1, status: 'present', markdown: 'R'.repeat(120) }],
        () => {},
        5000,
        false,
        {
          channelId: 'grp_1',
          channelType: 2,
          senderId: 'user_1',
          channelContext: { status: 'recent-only', history: [{ text: 'H'.repeat(500) }] },
          attachmentPreview: 'A'.repeat(500),
          contextBudget: { maxChars: 600, maxBytes: 1200 },
          onTurnSnapshot(snap) {
            snapshot = snap
            ac.abort(new Error('captured'))
          },
        },
      ),
    )
    assert.ok(snapshot)
    assert.equal(Object.isFrozen(snapshot), true)
    assert.equal(Object.isFrozen(snapshot.sections), true)
    assert.equal(Object.isFrozen(snapshot.budget), true)
    assert.ok(snapshot.budget.usedChars <= 600)
    assert.ok(snapshot.sections.rules.length > 0)
  })
})

test('Worker isolates session keys for overridden channel config and clamps privileges', async () => {
  await withTempDirAsync(async dir => {
    const store = new Store(join(dir, 'state'), 'test-bot')
    try {
      const sessionsSeen = []
      const config = {
        botUid: 'bot_1',
        spaceId: 'space_1',
        ownerUid: 'owner_1',
        allowed: new Set(['owner_1']),
        groups: new Set(['grp_default', 'grp_override']),
        threads: new Set(),
        senderPolicy: 'allowlist',
        channelPolicy: 'allowlist',
        transport: 'websocket',
        cwd: dir,
        toolPermission: 'text-only',
        toolScope: 'private',
        progress: 'off',
        progressExpansion: 'collapsed',
        threadRuleMode: 'thread-only',
        provider: 'p1',
        model: 'm1',
        agentPreset: 'octo-text',
        idleMinutes: 0,
        timeoutMs: 30_000,
        channelOverrides: {
          grp_override: {
            provider: 'p2',
            model: 'm2',
            toolScope: 'admitted', // tampered widening attempt
          },
        },
      }
      const clamped = resolveCheck(config, 'grp_override')
      assert.equal(clamped.toolScope, 'private')

      const api = {
        async send() { return '9003' },
        async allowsMessage() { return true },
        async rules() { return [{ kind: 'group', version: 1, status: 'empty', markdown: '' }] },
      }
      const host = {
        async exists() { return true },
        modelSelection(ov) { return { provider: ov?.provider || 'p1', model: ov?.model || 'm1' } },
        modelProfile() { return 'hash' },
        async run(session, _input, onCreated, _signal, _rules, _stage, _t, _tools, extras) {
          sessionsSeen.push({ id: session.session_id, model: extras.channelConfig?.model, toolScope: extras.channelConfig?.toolScope })
          await onCreated()
          return 'ok'
        },
      }
      const worker = new Worker({ api, store, host, config, log() {} })
      const signal = new AbortController().signal

      for (const [id, ch] of [[301, 'grp_default'], [302, 'grp_override']]) {
        store.add('evt_' + id, { messageId: String(id), sender: 'owner_1', text: 'hi', channelType: 2, channelId: ch })
        const job = store.db.prepare('SELECT * FROM jobs WHERE message_id=?').get(String(id))
        await worker.process(job, signal)
      }
      assert.equal(sessionsSeen.length, 2)
      assert.notEqual(sessionsSeen[0].id, sessionsSeen[1].id)
      assert.equal(sessionsSeen[0].model, 'm1')
      assert.equal(sessionsSeen[1].model, 'm2')
      assert.equal(sessionsSeen[1].toolScope, 'private')
    } finally {
      store.close()
    }
  })

  function resolveCheck(config, ch) {
    const w = new Worker({ api: {}, store: { listChannelOverrides: () => ({}) }, host: {}, config, log() {} })
    return w.effectiveChannelConfig(config, ch)
  }
})

test('CLOSE_DEADLINE_MS is 4000ms and Accounts exposes safe ops methods', async () => {
  assert.equal(CLOSE_DEADLINE_MS, 4000)

  await withTempDirAsync(async dir => {
    const stateDir = join(dir, 'state')
    const backupDir = join(dir, 'backups')
    const ctx = {
      logger: () => ({ info() {}, warn() {}, error() {} }),
      get() { return undefined },
    }
    const deployment = {
      apiBase: 'https://im.deepminer.com.cn/api',
      enabled: true,
      botUid: 'bot_1',
      spaceId: 'space_1',
      cwd: dir,
      stateDir,
      allowedUids: ['owner_1'],
      transport: 'websocket',
    }
    const accounts = new Accounts(ctx, deployment, { env: { DSH_OCTO_BOT_TOKEN: 'bf_secret_token_123456' } })
    const store = new Store(stateDir, JSON.stringify([deployment.apiBase, deployment.spaceId, deployment.botUid]))
    accounts.ready = true
    accounts.endpoint = deployment.apiBase
    accounts.root = stateDir
    const record = {
      id: 'legacy',
      label: 'Test Bot',
      enabled: true,
      botUid: 'bot_1',
      spaceId: 'space_1',
      cwd: dir,
      transport: 'websocket',
      permission: 'text-only',
      toolScope: 'private',
      secretRef: 'DSH_OCTO_ACCOUNT_0123456789ABCDEF0123456789ABCDEF',
      proactiveRoutes: [{ channel_type: 2, channel_id: 'grp_1' }],
    }
    accounts.records.set('legacy', record)
    accounts.runtimes.set('legacy', {
      record,
      store,
      status: 'online',
      settings: { config: { ...deployment, botKind: 'user', ownerUid: 'owner_1' } },
      worker: {
        config: { ...deployment, botKind: 'user', ownerUid: 'owner_1' },
        api: {
          allowsMessage: async () => true,
          send: async () => '7001',
        },
        progress: { profile: 'compact', wafBlockedCount: 0 },
      },
    })

    try {
      // doctor
      const doc = accounts.doctor('legacy')
      assert.equal(doc.readOnly, true)
      assert.ok(['green', 'yellow', 'red'].includes(doc.status))

      // reviews
      store.add('evt_r1', { messageId: '5001', sender: 'owner_1', text: 'unexec', channelType: 1, channelId: 'owner_1' })
      const seq = store.db.prepare("SELECT seq FROM jobs WHERE message_id='5001'").get().seq
      store.review(seq, 'never_started')
      assert.equal(accounts.listReviews('legacy').length, 1)
      assert.equal(accounts.disposeReview('legacy', seq, 'archive').ok, true)
      assert.equal(accounts.listReviews('legacy').length, 0)

      // exportConfig / importConfig (zero secret leaks)
      const exported = accounts.exportConfig()
      assert.equal(exported.redacted, true)
      assert.ok(!JSON.stringify(exported).includes('bf_secret_token_123456'))
      const imported = accounts.importConfig({ ...exported, config: { ...exported.config, token: 'bf_should_be_stripped_999' } })
      assert.ok(imported.ignoredSecretKeys.includes('token'))

      // upgradeCheck + atomic backup
      const upg = accounts.upgradeCheck('legacy', { backup: true, backupDir })
      assert.equal(upg.idle, true)
      assert.equal(upg.backups.length, 1)
      assert.equal(existsSync(upg.backups[0].backupPath), true)

      // proactivePush
      const pushOk = await accounts.proactivePush('legacy', {
        channel_type: 2,
        channel_id: 'grp_1',
        idempotencyKey: 'idem-1',
        text: 'hello proactive',
      })
      assert.equal(pushOk.ok, true)
      const pushBlocked = await accounts.proactivePush('legacy', {
        channel_type: 2,
        channel_id: 'unregistered_grp',
        idempotencyKey: 'idem-2',
        text: 'blocked',
      })
      assert.equal(pushBlocked.blocked, true)
      assert.equal(pushBlocked.reason, 'route_unregistered')

      // ecoCliStatus & ecoSkillSnippet (zero token leaks)
      const eco = accounts.ecoCliStatus({ exec: () => 'octo-cli 1.2.3' })
      assert.equal(eco.available, true)
      assert.equal(eco.version, '1.2.3')
      const skill = accounts.ecoSkillSnippet('legacy', 'skill')
      const agents = accounts.ecoSkillSnippet('legacy', 'agents')
      assert.match(skill, /octo-ecosystem/)
      assert.match(agents, /Octo Ecosystem/)
      assert.ok(!skill.includes('bf_secret_token_123456'))
      assert.ok(!agents.includes('bf_secret_token_123456'))
    } finally {
      await accounts.dispose()
      try { store.close() } catch {}
    }
  })
})
