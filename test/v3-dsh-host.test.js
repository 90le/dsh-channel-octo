import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  APPROVAL_CHOICES,
  ApprovalAdapter,
  DshHost,
  QuestionBridge,
  RunClock,
  RunContinuations,
  RunInbox,
  checkHostAuth,
  prepareInput,
  probeHostCapabilities,
  readDeliverable,
  readInstruction,
  readWorkspaceInstructions,
  resolveAgentPreset,
  saveInstruction,
  sessionExists,
} from '../src/infra/dsh/index.ts'

function createEventBus() {
  const listeners = new Map()
  return {
    on(event, listener) {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return () => set.delete(listener)
    },
    emit(event, ...args) {
      for (const listener of [...(listeners.get(event) ?? [])]) {
        listener(...args)
      }
    },
  }
}

function makeFakeInbox() {
  const inbox = {
    nextStep: [],
    nextTurn: [],
    get hasPending() {
      return this.nextStep.length > 0 || this.nextTurn.length > 0
    },
    locate(id) {
      const stepIdx = this.nextStep.findIndex((m) => m.id === id)
      if (stepIdx >= 0) return { target: 'nextStep', index: stepIdx }
      const turnIdx = this.nextTurn.findIndex((m) => m.id === id)
      if (turnIdx >= 0) return { target: 'nextTurn', index: turnIdx }
      return undefined
    },
    mutate(target, index, deleteCount, items) {
      this[target].splice(index, deleteCount, ...items)
    },
    remove(id) {
      const loc = this.locate(id)
      if (loc) this.mutate(loc.target, loc.index, 1, [])
    },
    claim(target, _turn) {
      const chosen = [...this.nextStep, ...(target === 'next-turn' ? this.nextTurn.slice(0, 1) : [])]
      for (const msg of chosen) this.remove(msg.id)
      return chosen
    },
  }
  return inbox
}

describe('capabilities & preset resolution (0.3.x / 0.4.x+)', () => {
  it('probes absent optional services cleanly as false', () => {
    const caps = probeHostCapabilities({ get: () => undefined })
    assert.deepEqual(caps, {
      webServer: false,
      connectionAdmit: false,
      permissionPresets: false,
      userQuestions: false,
      compaction: false,
      speechToText: false,
      credentials: false,
      workspaceRegistry: false,
      subagents: false,
      jobs: false,
      llm: false,
      progressUpdates: false,
    })
  })

  it('detects 0.3.x full services via runtime feature detection', () => {
    const services = {
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      permissionPresets: { set: () => {}, current: () => 'standard' },
      userQuestions: { answer: () => true },
      compaction: { compactManual: async () => ({}) },
      speechToText: { transcribe: async () => 'hello' },
      credentials: { resolve: () => 'x', set: () => {} },
      workspaceRegistry: { list: () => [] },
      subagents: { waitForChildren: async () => false },
      jobs: { list: () => [] },
      llm: { listModels: () => [] },
    }
    const caps = probeHostCapabilities({
      webServer: { register: () => () => {} },
      get: (name) => services[name],
    })
    assert.equal(caps.webServer, true)
    assert.equal(caps.connectionAdmit, true)
    assert.equal(caps.permissionPresets, true)
    assert.equal(caps.userQuestions, true)
    assert.equal(caps.compaction, true)
    assert.equal(caps.speechToText, true)
    assert.equal(caps.credentials, true)
    assert.equal(caps.workspaceRegistry, true)
    assert.equal(caps.subagents, true)
    assert.equal(caps.jobs, true)
    assert.equal(caps.llm, true)
    assert.equal(caps.progressUpdates, false)
  })

  it('detects 0.4.x+ progressUpdates, compactIfNeeded, and speech.recognize', () => {
    const services = {
      compaction: { compactIfNeeded: async () => ({}) },
      speech: { recognize: async () => ({ text: 'ok' }) },
      progressUpdates: { publish: () => {} },
    }
    const caps = probeHostCapabilities({ get: (name) => services[name] })
    assert.equal(caps.compaction, true)
    assert.equal(caps.speechToText, true)
    assert.equal(caps.progressUpdates, true)
  })

  it('resolveAgentPreset never returns legacy octo-text', () => {
    assert.equal(resolveAgentPreset({ agentPresets: { defaultId: 'coding', mount: async () => {} } }, undefined), 'coding')
    assert.equal(resolveAgentPreset({ agentPresets: { defaultId: 'coding', mount: async () => {} } }, 'octo-text'), 'coding')
    assert.equal(resolveAgentPreset({ agentPresets: { defaultId: 'octo-text', mount: async () => {} } }, 'octo-text'), 'standard')
    assert.equal(resolveAgentPreset(undefined, '  research  '), 'research')
    assert.equal(resolveAgentPreset(undefined, ''), 'standard')
  })
})

describe('checkHostAuth fail-closed gate (0.3.x / 0.4.x+)', () => {
  it('never calls legacy 0.2.x connection.requestRejection and fails closed with 503', () => {
    let legacyCalled = false
    const ctx = {
      get: (name) =>
        name === 'connection'
          ? {
              requestRejection() {
                legacyCalled = true
                return undefined
              },
            }
          : undefined,
    }
    assert.equal(checkHostAuth(ctx, undefined, { url: '/api/dsh-channel-octo/overview', headers: { host: 'localhost' } }), 503)
    assert.equal(legacyCalled, false)
  })

  it('admits owner principal and rejects non-owner or rejected requests', () => {
    const makeCtx = (admit) => ({
      webServer: { protocol: 'http:', register: () => () => {} },
      get: (name) => (name === 'connection' ? { admit } : undefined),
    })
    const req = { method: 'GET', url: '/api/dsh-channel-octo/overview', headers: { host: '127.0.0.1:3000' } }

    assert.equal(checkHostAuth(makeCtx(() => ({ peer: { principal: { kind: 'owner' } } })), undefined, req), undefined)
    assert.equal(checkHostAuth(makeCtx(() => ({ peer: { principal: { kind: 'guest' } } })), undefined, req), 403)
    assert.equal(checkHostAuth(makeCtx(() => ({ rejection: 401 })), undefined, req), 401)
    assert.equal(checkHostAuth(makeCtx(() => ({ rejection: null })), undefined, req), 401)
    assert.equal(checkHostAuth(makeCtx(() => null), undefined, req), 503)
  })

  it('falls back to host-authorized owner peer when connection.admit throws on un-injected context', () => {
    const ctx = {
      get: (name) =>
        name === 'connection'
          ? {
              admit() {
                throw new Error('missing authentication scope')
              },
            }
          : undefined,
    }
    const req = { url: '/api/dsh-channel-octo/overview', headers: { host: 'localhost' } }
    assert.equal(checkHostAuth(ctx, undefined, req, { principal: { kind: 'owner' } }), undefined)
    assert.equal(checkHostAuth(ctx, undefined, req, { principal: { kind: 'viewer' } }), 403)
    const aborted = AbortSignal.abort()
    assert.equal(checkHostAuth(ctx, undefined, req, { principal: { kind: 'owner' }, signal: aborted }), 401)
    assert.equal(checkHostAuth(ctx, undefined, req, undefined), 503)
  })
})

describe('RunClock pause/resume', () => {
  it('pauses during nested holds and expires only after execution resumes', async () => {
    const clock = new RunClock(80)
    await new Promise((r) => setTimeout(r, 25))
    clock.pause()
    clock.pause()
    assert.equal(clock.paused, true)
    await new Promise((r) => setTimeout(r, 90))
    assert.equal(clock.signal.aborted, false)
    clock.resume()
    assert.equal(clock.paused, true)
    clock.resume()
    assert.equal(clock.paused, false)
    await new Promise((r) => setTimeout(r, 90))
    assert.equal(clock.signal.aborted, true)
    assert.equal(clock.signal.reason?.name, 'TimeoutError')
  })

  it('supports unlimited timeout and validates invalid inputs', async () => {
    const unlimited = new RunClock('unlimited')
    unlimited.pause()
    unlimited.resume()
    assert.equal(unlimited.signal.aborted, false)
    unlimited.close()
    assert.throws(() => new RunClock(-1), /invalid_timeouts/)
  })
})

describe('RunInbox Web vs Octo turn isolation', () => {
  it('hides Web messages from Octo driver while keeping them visible and restoring on release', () => {
    const bus = createEventBus()
    const inbox = makeFakeInbox()
    let woken = 0
    const agent = {
      id: 'sess-1',
      inbox,
      dispatch: { emit: () => {} },
      wakeDriver: () => {
        woken++
      },
      kick: () => ({
        step: agent.inbox.nextStep.map((m) => m.id),
        turn: agent.inbox.nextTurn.map((m) => m.id),
        hasPending: agent.inbox.hasPending,
      }),
    }
    const octoMsg = { id: 'octo-1', source: { kind: 'user' } }
    const webMsg = { id: 'web-1', source: { kind: 'web' } }
    inbox.nextTurn.push(octoMsg, webMsg)

    const traffic = new RunInbox(
      { agents: { get: () => agent, list: () => [agent] }, on: bus.on },
      agent,
      (_r, msg) => msg.id === 'octo-1',
    )
    traffic.admit(agent, octoMsg)

    // External API/UI readers see the full durable inbox.
    assert.equal(agent.inbox.nextTurn.length, 2)
    // Inside kick(), the driver sees ONLY the admitted Octo message.
    assert.deepEqual(agent.kick(), { step: [], turn: ['octo-1'], hasPending: true })
    assert.equal(traffic.deferred, true)

    // Release restores native inbox and wakes parked Web message.
    traffic.release(true)
    assert.equal(agent.inbox, inbox)
    assert.equal(woken, 1)
  })
})

describe('DshHost isolation, compaction, STT, and session state', () => {
  it('refuses to mutate Web-owned writer permissions and rejects octo-text reuse', async () => {
    const bus = createEventBus()
    const agent = {
      id: 'sess-shared',
      status: 'idle',
      session: { id: 'sess-shared', seq: 1, header: { cwd: '/ws' } },
      ctx: { get: () => undefined, on: bus.on },
      inbox: makeFakeInbox(),
      whenIdle: async () => {},
      followup: () => {},
    }
    const ctx = {
      get: (name) =>
        name === 'permissionPresets'
          ? { current: () => 'read-only', set: () => { throw new Error('must_not_mutate_web_writer') } }
          : undefined,
      logger: () => ({ info() {}, warn() {}, error() {} }),
      on: bus.on,
      agents: { get: () => agent, list: () => [agent], create: async () => { throw new Error('unused') }, resume: async () => { throw new Error('unused') } },
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
      agentPresets: { defaultId: 'standard', composedPreset: () => 'standard', mount: async () => {} },
      sessions: { flush: async () => {} },
    }
    const host = new DshHost(ctx, '/ws', 5_000, { permission: 'full-access' })
    await assert.rejects(
      () => host.run({ session_id: 'sess-shared', created: true }, 'hi', () => {}, new AbortController().signal, undefined, () => {}, 5_000, true),
      /session_requires_owned_writer/,
    )

    // Legacy octo-text composed preset must not match standard.
    ctx.agentPresets.composedPreset = () => 'octo-text'
    await assert.rejects(
      () => host.run({ session_id: 'sess-shared', created: true }, 'hi', () => {}, new AbortController().signal, undefined, () => {}, 5_000, false),
      /session_preset_conflict/,
    )
  })

  it('never injects duplicate AGENTS.md and injects SOUL.md only during active Octo turns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-host-test-'))
    try {
      writeFileSync(join(dir, 'AGENTS.md'), '# Workspace AGENTS\nDo not duplicate me.', 'utf8')
      writeFileSync(join(dir, 'SOUL.md'), 'Speak concisely in Chinese.', 'utf8')

      const bus = createEventBus()
      const contextEntries = []
      const scoped = {
        get(name) {
          if (name === 'tools') return { restrict: () => () => {}, guard: () => () => {}, presentAs: () => () => {} }
          if (name === 'systemPrompt') {
            return {
              context(spec) {
                contextEntries.push(spec)
                return () => {}
              },
              section: () => () => {},
            }
          }
          return undefined
        },
        on: bus.on,
      }

      const inbox = makeFakeInbox()
      const agent = {
        id: 'sess-octo',
        status: 'idle',
        session: { id: 'sess-octo', seq: 1, header: { cwd: dir } },
        ctx: scoped,
        inbox,
        dispatch: { emit: bus.emit },
        whenIdle: async () => {},
        kick: () => {},
        wakeDriver: () => {},
        followup(msg) {
          queueMicrotask(() => {
            bus.emit('agent/inbox/inserted', { agent, message: msg })
            bus.emit('agent/inbox/claimed', { agent, message: msg, turn: 1 })
            const soulSpec = contextEntries.find((e) => e.name === 'dsh-channel-octo.soul')
            assert.ok(soulSpec, 'SOUL.md context must be registered')
            assert.match(soulSpec.text(), /Speak concisely in Chinese/)
            bus.emit('session/event', agent.session, {
              type: 'assistant/message',
              data: { turn: 1, message: { content: [{ type: 'text', text: '收到' }] } },
            })
            bus.emit('session/event', agent.session, {
              type: 'turn/end',
              data: { turn: 1, reason: { kind: 'completed' } },
            })
          })
        },
      }

      let disposed = false
      const ctx = {
        get: () => undefined,
        logger: () => ({ info() {}, warn() {}, error() {} }),
        on: bus.on,
        agents: {
          get: () => undefined,
          list: () => [],
          create: async (opts) => {
            await opts.setup(scoped, agent)
            return {
              agent,
              dispose: async () => {
                disposed = true
              },
            }
          },
          resume: async () => {
            throw new Error('unused')
          },
        },
        agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
        agentPresets: { defaultId: 'standard', mount: async () => {} },
        sessions: { flush: async () => {} },
      }

      const host = new DshHost(ctx, dir, 5_000, { permission: 'text-only' })
      const reply = await host.run(
        { session_id: 'sess-octo', created: false },
        '你好',
        () => {},
        new AbortController().signal,
        undefined,
      )
      assert.equal(reply, '收到')
      assert.equal(disposed, true)
      assert.equal(contextEntries.some((e) => /agents/i.test(e.name)), false)
      // After turn ends, SOUL.md context must return empty string.
      const soulSpec = contextEntries.find((e) => e.name === 'dsh-channel-octo.soul')
      assert.equal(soulSpec.text(), '')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses to forward contaminated/mixed Web+Octo turns', async () => {
    const bus = createEventBus()
    const scoped = {
      get: (name) => (name === 'tools' ? { restrict: () => () => {}, guard: () => () => {} } : undefined),
      on: bus.on,
    }
    const agent = {
      id: 'sess-mix',
      status: 'idle',
      session: { id: 'sess-mix', seq: 1, header: { cwd: '/ws' } },
      ctx: scoped,
      inbox: makeFakeInbox(),
      dispatch: { emit: bus.emit },
      whenIdle: async () => {},
      kick: () => {},
      wakeDriver: () => {},
      followup(msg) {
        queueMicrotask(() => {
          bus.emit('agent/inbox/claimed', { agent, message: msg, turn: 2 })
          // Web message sneaks into same turn.
          bus.emit('agent/inbox/claimed', { agent, message: { id: 'web-99', source: { kind: 'web' } }, turn: 2 })
          bus.emit('session/event', agent.session, {
            type: 'assistant/message',
            data: { turn: 2, message: { content: [{ type: 'text', text: 'secret web reply' }] } },
          })
          bus.emit('session/event', agent.session, {
            type: 'turn/end',
            data: { turn: 2, reason: { kind: 'completed' } },
          })
        })
      },
    }
    const ctx = {
      get: () => undefined,
      logger: () => ({ info() {}, warn() {}, error() {} }),
      on: bus.on,
      agents: {
        get: () => undefined,
        list: () => [],
        create: async (opts) => {
          await opts.setup(scoped, agent)
          return { agent, dispose: async () => {} }
        },
        resume: async () => {
          throw new Error('unused')
        },
      },
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
      agentPresets: { defaultId: 'standard', mount: async () => {} },
      sessions: { flush: async () => {} },
    }
    const host = new DshHost(ctx, '/ws', 5_000, { permission: 'text-only' })
    await assert.rejects(
      () => host.run({ session_id: 'sess-mix', created: false }, 'hi', () => {}, new AbortController().signal, undefined),
      /shared_turn_not_forwarded/,
    )
  })

  it('compactSession probes compactManual then compactIfNeeded', async () => {
    const idleAgent = { id: 's1', status: 'idle', session: { id: 's1' } }
    let manualCalls = 0
    let fallbackCalls = 0

    const hostManual = new DshHost(
      {
        get: (n) =>
          n === 'compaction'
            ? {
                compactManual: async () => {
                  manualCalls++
                  return { freed: 1200 }
                },
              }
            : undefined,
        logger: () => ({ info() {}, warn() {}, error() {} }),
        on: () => () => {},
        agents: { get: () => idleAgent, create: async () => { throw new Error('unused') }, resume: async () => { throw new Error('unused') } },
        agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
        sessions: { flush: async () => {} },
      },
      '/ws',
    )
    const r1 = await hostManual.compactSession('s1')
    assert.equal(r1.ok, true)
    assert.equal(r1.compacted, true)
    assert.equal(manualCalls, 1)

    const hostFallback = new DshHost(
      {
        get: (n) =>
          n === 'compaction'
            ? {
                compactIfNeeded: async (_agent, reason) => {
                  assert.equal(reason, 'pressure')
                  fallbackCalls++
                  return { freed: 500 }
                },
              }
            : undefined,
        logger: () => ({ info() {}, warn() {}, error() {} }),
        on: () => () => {},
        agents: { get: () => idleAgent, create: async () => { throw new Error('unused') }, resume: async () => { throw new Error('unused') } },
        agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
        sessions: { flush: async () => {} },
      },
      '/ws',
    )
    const r2 = await hostFallback.compactSession('s1')
    assert.equal(r2.ok, true)
    assert.equal(fallbackCalls, 1)

    const hostMissing = new DshHost(
      {
        get: () => undefined,
        logger: () => ({ info() {}, warn() {}, error() {} }),
        on: () => () => {},
      },
      '/ws',
    )
    assert.deepEqual(await hostMissing.compactSession('s1'), { ok: false, reason: 'compaction_unavailable' })
  })

  it('transcribeAudio probes speechToText and speech fallback, exists checks persistence', async () => {
    const host1 = new DshHost(
      {
        get: (n) => (n === 'speechToText' ? { transcribe: async () => '  你好世界  ' } : undefined),
        logger: () => ({ info() {}, warn() {}, error() {} }),
        on: () => () => {},
      },
      '/ws',
    )
    assert.equal(await host1.transcribeAudio({ bytes: new Uint8Array([1, 2, 3]), mime: 'audio/wav' }), '你好世界')
    assert.equal(await host1.transcribeAudio({ bytes: new Uint8Array(0) }), '')

    const host2 = new DshHost(
      {
        get: (n) =>
          n === 'speech'
            ? { recognize: async () => ({ text: 'fallback ok' }) }
            : n === 'sessionPersistence'
              ? { stat: async (id) => (id === 'saved' ? { id } : null) }
              : undefined,
        logger: () => ({ info() {}, warn() {}, error() {} }),
        on: () => () => {},
        agents: { get: () => undefined, create: async () => { throw new Error('unused') }, resume: async () => { throw new Error('unused') } },
      },
      '/ws',
    )
    assert.equal(await host2.transcribeAudio({ bytes: new Uint8Array([4]) }), 'fallback ok')
    assert.equal(await host2.exists('saved'), true)
    assert.equal(await host2.exists('missing'), false)
    assert.equal(await sessionExists({ get: () => undefined }, 'unknown'), undefined)
  })
})

describe('workspace instructions conflict detection (AGENTS.md / SOUL.md)', () => {
  it('reads, saves with optimistic revision check, and rejects stale writes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-inst-test-'))
    try {
      const initial = readInstruction(dir, 'SOUL.md')
      assert.equal(initial.state, 'missing')
      assert.equal(initial.revision, 'missing')

      const saved = saveInstruction(dir, 'SOUL.md', { text: '# Persona\nHelpful', revision: 'missing' })
      assert.equal(saved.state, 'present')
      assert.equal(saved.text, '# Persona\nHelpful')

      // Stale 'missing' revision must fail with instruction_changed.
      assert.throws(
        () => saveInstruction(dir, 'SOUL.md', { text: 'overwrite', revision: 'missing' }),
        /instruction_changed/,
      )

      // External edit on disk invalidates previous revision.
      writeFileSync(join(dir, 'SOUL.md'), '# External edit', 'utf8')
      assert.throws(
        () => saveInstruction(dir, 'SOUL.md', { text: 'stale write', revision: saved.revision }),
        /instruction_changed/,
      )
      assert.equal(readFileSync(join(dir, 'SOUL.md'), 'utf8'), '# External edit')

      // DTO helper reads both files cleanly.
      const dto = readWorkspaceInstructions(dir)
      assert.equal(dto.files['AGENTS.md'].exists, false)
      assert.equal(dto.files['SOUL.md'].exists, true)

      // Reject > 32 KiB writes and disallowed filenames.
      assert.throws(
        () => saveInstruction(dir, 'AGENTS.md', { text: 'a'.repeat(32 * 1024 + 1), revision: 'missing' }),
        /invalid_instruction/,
      )
      assert.throws(() => readInstruction(dir, 'SECRET.md'), /invalid_instruction/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('deliverable confinement & attachment preparation', () => {
  it('reads regular workspace files and rejects traversal, credentials, private keys, and symlinks', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-media-root-'))
    const outside = mkdtempSync(join(tmpdir(), 'dsh-media-outside-'))
    try {
      mkdirSync(join(root, 'out'))
      writeFileSync(join(root, 'out', 'report.txt'), 'safe report', 'utf8')
      writeFileSync(join(root, '.env'), 'SECRET=1', 'utf8')
      writeFileSync(join(root, 'fake.txt'), '-----BEGIN PRIVATE KEY-----\nABC\n', 'utf8')
      writeFileSync(join(outside, 'secret.txt'), 'outside data', 'utf8')

      const ok = await readDeliverable(root, 'out/report.txt')
      assert.equal(ok.name, 'report.txt')
      assert.equal(ok.mime, 'text/plain')
      assert.equal(ok.bytes.toString('utf8'), 'safe report')

      await assert.rejects(() => readDeliverable(root, '../secret.txt'), /invalid_deliverable_path/)
      await assert.rejects(() => readDeliverable(root, '.env'), /deliverable_credential_blocked/)
      await assert.rejects(() => readDeliverable(root, 'fake.txt'), /deliverable_credential_blocked/)
      await assert.rejects(() => readDeliverable(root, 'CON.txt'), /invalid_deliverable_path/)

      try {
        symlinkSync(join(outside, 'secret.txt'), join(root, 'escape.txt'))
        await assert.rejects(() => readDeliverable(root, 'escape.txt'), /deliverable_outside_workspace/)
      } catch (error) {
        // Windows without symlink privilege may throw EPERM when creating test symlink.
        if (error?.code !== 'EPERM') throw error
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('prepareInput inlines safe UTF-8 text and stores sniffed PNG images', async () => {
    const saved = []
    const ctx = {
      get: (name) =>
        name === 'attachments'
          ? {
              saveImages: async (imgs) => {
                saved.push(...imgs)
                return imgs.map((_i, idx) => ({ id: `img-${idx}` }))
              },
            }
          : undefined,
    }
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])
    const parts = await prepareInput(ctx, null, 'Check these', [
      { bytes: Buffer.from('hello world', 'utf8'), name: 'note.txt', mime: 'text/plain' },
      { bytes: png, name: 'shot.bin', mime: 'application/octet-stream' },
    ])
    assert.equal(parts[0].type, 'text')
    assert.equal(parts[1].type, 'text')
    assert.match(parts[1].text, /hello world/)
    assert.equal(parts[2].type, 'image')
    assert.equal(saved[0].mediaType, 'image/png')
  })
})

describe('ApprovalAdapter & QuestionBridge (no deferred forms)', () => {
  it('ApprovalAdapter grants allowed-once only for complete unredacted args and blocks redacted secrets', async () => {
    const session = { id: 'sess-a', header: { cwd: '/ws' } }
    const agent = { id: 'sess-a', session }
    const waiting = []
    let answerMode = 'allow'
    const adapter = new ApprovalAdapter({
      agent,
      runId: 'run-1',
      requester: 'u1',
      signal: new AbortController().signal,
      getTurn: () => 1,
      authorize: () => true,
      onWaiting: (w) => waiting.push(w),
      onQuestion: async (questions) => {
        const q = questions[0]
        const selected = answerMode === 'allow' ? [APPROVAL_CHOICES.allow] : [APPROVAL_CHOICES.reject]
        return { answers: [{ id: q.id, selected }] }
      },
    })

    // Unredacted call -> allowed-once
    adapter.observe(session, {
      type: 'tool/call',
      data: { turn: 1, callId: 'c1', name: 'read_file', arguments: JSON.stringify({ path: 'README.md' }) },
    })
    assert.equal(await adapter.handle({ agent, callId: 'c1', toolName: 'read_file' }, () => 'unavailable'), 'allowed-once')

    // Redacted secret -> cannot allow
    adapter.observe(session, {
      type: 'tool/call',
      data: { turn: 1, callId: 'c2', name: 'http_req', arguments: JSON.stringify({ apiKey: 'sk-1234567890abcdef' }) },
    })
    const outcome = await adapter.handle({ agent, callId: 'c2', toolName: 'http_req' }, () => 'unavailable')
    assert.equal(outcome, 'unavailable')
    assert.deepEqual(waiting, [true, false, true, false])
    adapter.dispose()
  })

  it('QuestionBridge answers synchronously and exposes no deferred form method', async () => {
    const sent = []
    const bridge = new QuestionBridge({
      api: {
        send: async (_cid, text) => {
          sent.push(text)
        },
      },
      store: {
        bindCard() {},
        finishQuestionCard() {},
        questionFeedbackSent() {},
        unfinishedQuestionCards: () => [],
      },
    })
    assert.equal('form' in bridge, false)

    const asking = bridge.ask(
      [{ id: 'q1', question: 'Pick env', options: [{ label: 'staging' }, { label: 'prod' }] }],
      { sender: 'u1', session_id: 's1', channel_id: 'g1', channel_type: 2 },
      new AbortController().signal,
    )
    await new Promise((r) => setTimeout(r, 10))
    const active = bridge.match({ sender: 'u1', channelId: 'g1', channelType: 2 })
    assert.ok(active)
    assert.equal(bridge.text(active, '2'), true)
    const res = await asking
    assert.deepEqual(res, { answers: [{ id: 'q1', selected: ['prod'] }] })
    assert.equal(sent.length, 1)
  })

  function existingSession() {
    const bus = createEventBus()
    const scoped = {
      get: (name) => (name === 'tools' ? { restrict: () => () => {}, guard: () => () => {} } : undefined),
      on: bus.on,
    }
    const agent = {
      id: 'sess-existing',
      status: 'idle',
      session: { id: 'sess-existing', seq: 1, header: { cwd: '/ws' } },
      ctx: scoped,
      inbox: makeFakeInbox(),
      dispatch: { emit: bus.emit },
      whenIdle: async () => {},
      kick: () => {},
      wakeDriver: () => {},
      followup(msg) {
        queueMicrotask(() => {
          bus.emit('agent/inbox/inserted', { agent, message: msg })
          bus.emit('agent/inbox/claimed', { agent, message: msg, turn: 1 })
          bus.emit('session/event', agent.session, {
            type: 'assistant/message',
            data: { turn: 1, message: { content: [{ type: 'text', text: 'resumed ok' }] } },
          })
          bus.emit('session/event', agent.session, {
            type: 'turn/end',
            data: { turn: 1, reason: { kind: 'completed' } },
          })
        })
      },
    }

    let resumed = 0
    const ctx = {
      get: () => undefined,
      logger: () => ({ info() {}, warn() {}, error() {} }),
      on: bus.on,
      agents: {
        get: () => undefined,
        list: () => [],
        create: async () => {
          const err = new Error('session "sess-existing" already exists')
          err.name = 'SessionAlreadyExistsError'
          throw err
        },
        resume: async (opts) => {
          resumed += 1
          assert.equal(opts.resumeSessionId, 'sess-existing')
          await opts.setup(scoped, agent)
          return { agent, dispose: async () => {} }
        },
      },
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
      agentPresets: { defaultId: 'standard', mount: async () => {} },
      sessions: { flush: async () => {} },
    }

    return { ctx, agent, resumeCount: () => resumed }
  }

  it('applies an explicit model to a resumed session before dispatch and preserves inherited choices', async () => {
    const { ctx, agent } = existingSession()
    const target = { provider: 'zai-coding-cn', model: 'glm-5.3-flash', reasoningEffort: 'max' }
    let current = { provider: 'magpie', model: 'old' }
    const routes = [], selections = []
    agent.model = { current: () => current, select(value) { selections.push(value); current = value } }
    const send = agent.followup.bind(agent)
    agent.followup = msg => { routes.push(current); send(msg) }
    const run = profile => new DshHost(ctx, '/ws', 5000, { permission: 'text-only', ...profile })
      .run({ session_id: agent.id, created: true }, 'hello', () => {}, new AbortController().signal)
    const old = current
    await run({})
    await run(target)
    await run(target)
    assert.deepEqual(routes, [old, target, target])
    assert.deepEqual(selections, [target])
    current = old
    agent.model.select = () => {}
    await assert.rejects(run(target), /model_configuration_changed/)
    assert.equal(routes.length, 3)
  })

  it('recovers from SessionAlreadyExistsError on create by resuming and calling onCreated', async () => {
    const { ctx, resumeCount } = existingSession()
    let createdCalled = 0
    const host = new DshHost(ctx, '/ws', 5_000, { permission: 'text-only' })
    const reply = await host.run(
      { session_id: 'sess-existing', created: false },
      'hello',
      () => { createdCalled += 1 },
      new AbortController().signal,
      undefined,
    )
    assert.equal(reply, 'resumed ok')
    assert.equal(resumeCount(), 1)
    assert.equal(createdCalled, 1)
  })

  it('extracts safe redacted tool targets, durations, and step_start events without leaking secrets', async () => {
    const { createProgressEvents } = await import('../src/infra/dsh/turn-context.ts')
    let now = 1000
    const extractor = createProgressEvents(() => now)

    const stepItem = extractor.extract({ type: 'step/start', data: { step: 2 } })
    assert.deepEqual(stepItem, { kind: 'step_start', callId: 'step:2', toolName: 'step', step: 2 })

    const startItem = extractor.extract({
      type: 'tool/call',
      data: {
        callId: 'c_1',
        name: 'read_file',
        arguments: JSON.stringify({ path: '/srv/app/src/turn-runner.ts', token: 'bf_secret_123456' }),
      },
    })
    assert.equal(startItem.kind, 'tool_start')
    assert.equal(startItem.target, 'turn-runner.ts')

    const secretCmd = extractor.extract({
      type: 'tool/call',
      data: {
        callId: 'c_2',
        name: 'exec_command',
        arguments: JSON.stringify({ command: 'curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef" https://example.com' }),
      },
    })
    assert.equal(secretCmd.target.includes('eyJhbGci'), false)

    now = 1450
    const endItem = extractor.extract({
      type: 'tool/result',
      data: { message: { toolCallId: 'c_1', isError: false } },
    })
    assert.equal(endItem.kind, 'tool_end')
    assert.equal(endItem.durationMs, 450)
    assert.equal(endItem.target, 'turn-runner.ts')
    assert.equal(endItem.status, 'completed')
  })

  it('readDeliverable accepts absolute paths inside cwd while rejecting paths outside cwd', async () => {
    const { readDeliverable } = await import('../src/infra/dsh/media.ts')
    const rootDir = mkdtempSync(join(tmpdir(), 'dsh-deliv-abs-'))
    const outsideDir = mkdtempSync(join(tmpdir(), 'dsh-deliv-out-'))
    try {
      const insideFile = join(rootDir, 'report.txt')
      const outsideFile = join(outsideDir, 'secret.txt')
      writeFileSync(insideFile, 'hello deliverable', 'utf8')
      writeFileSync(outsideFile, 'nope', 'utf8')

      const ok = await readDeliverable(rootDir, insideFile)
      assert.equal(ok.name, 'report.txt')
      assert.equal(ok.bytes.toString('utf8'), 'hello deliverable')

      await assert.rejects(() => readDeliverable(rootDir, outsideFile), /deliverable_outside_workspace/)
      await assert.rejects(() => readDeliverable(rootDir, '../outside.txt'), /invalid_deliverable_path/)
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('QuestionBridge sends hybrid choice+custom card, handles skip, and locks approval cards', async () => {
    const sentCards = []
    const receipts = []
    const bridge = new QuestionBridge({
      api: {
        send: async () => {},
        editProgress: async (_route, _mid, frame) => {
          receipts.push(frame)
        },
      },
      sendCard: async (route, card) => {
        sentCards.push({ route, card })
        return { binding: { messageId: `m_${sentCards.length}`, route: { channel_id: route.channel_id, channel_type: route.channel_type } } }
      },
      store: {
        bindCard() {},
        finishQuestionCard() {},
        questionFeedbackSent() {},
        unfinishedQuestionCards: () => [],
      },
    })

    // 1. Hybrid question: choice + optional custom text + skip button
    const ask1 = bridge.ask(
      [{ id: 'q1', question: '写入方案?', options: [{ label: '按草案' }, { label: '只改公告' }] }],
      { sender: 'u1', session_id: 's1', channel_id: 'g1', channel_type: 2 },
      new AbortController().signal,
    )
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(sentCards[0].card.inputs.length, 2)
    assert.equal(sentCards[0].card.inputs[0].kind, 'choice')
    assert.equal(sentCards[0].card.inputs[1].kind, 'text')
    assert.deepEqual(sentCards[0].card.actions.map((a) => a.id), ['answer', 'skip'])
    const act1 = bridge.match({ sender: 'u1', channelId: 'g1', channelType: 2 })
    assert.equal(bridge.card(act1, act1.key, 'q1', { actionId: 'answer', values: { selection: 'q1', custom: '加一条置顶' } }), true)
    assert.deepEqual(await ask1, { answers: [{ id: 'q1', selected: ['按草案'], custom: '加一条置顶' }] })
    assert.ok(receipts[0].title.includes('提问回执'))

    // 2. Skip button works for normal questions
    const ask2 = bridge.ask(
      [{ id: 'q2', question: '是否继续?', options: [{ label: '是' }, { label: '否' }] }],
      { sender: 'u1', session_id: 's1', channel_id: 'g1', channel_type: 2 },
      new AbortController().signal,
    )
    await new Promise((r) => setTimeout(r, 10))
    const act2 = bridge.match({ sender: 'u1', channelId: 'g1', channelType: 2 })
    assert.equal(bridge.card(act2, act2.key, undefined, { actionId: 'skip', values: {} }), true)
    assert.deepEqual(await ask2, { answers: [{ id: 'q2', selected: [] }] })

    // 3. Strict approval card: NO custom text input, NO skip button, refuses skip/custom
    const ask3 = bridge.ask(
      [{ id: 'a1', intent: 'approval', question: '允许执行?', detail: 'read README.md', options: [{ label: '仅批准这一次' }, { label: '拒绝这次操作' }] }],
      { sender: 'u1', session_id: 's1', channel_id: 'g1', channel_type: 2 },
      new AbortController().signal,
    )
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(sentCards[2].card.inputs, undefined)
    assert.equal(sentCards[2].card.choice.required, true)
    assert.deepEqual(sentCards[2].card.actions.map((a) => a.id), ['answer'])
    const act3 = bridge.match({ sender: 'u1', channelId: 'g1', channelType: 2 })
    assert.equal(bridge.card(act3, act3.key, undefined, { actionId: 'skip', values: {} }), false)
    assert.equal(bridge.card(act3, act3.key, 'q1', { actionId: 'answer', values: { selection: 'q1', custom: 'hack' } }), false)
    assert.equal(bridge.card(act3, act3.key, 'q1', { actionId: 'answer', values: { selection: 'q1' } }), true)
    assert.deepEqual(await ask3, { answers: [{ id: 'a1', selected: ['仅批准这一次'] }] })
    assert.ok(receipts[2].title.includes('审批回执'))
  })
})

for (const timing of ['claimed', 'late', 'unclaimed']) {
  it('native steer ownership ' + timing, async () => {
    const bus = createEventBus()
    const inbox = makeFakeInbox()
    const scoped = {
      get: name => name === 'tools' ? { restrict: () => () => {}, guard: () => () => {} } : undefined,
      on: bus.on,
    }
    let submit, accepted, reservations = 0
    const agent = {
      id: 'sess-steer', status: 'idle', session: { id: 'sess-steer', seq: 1, header: { cwd: '/ws' } },
      ctx: scoped, inbox, dispatch: { emit: bus.emit }, whenIdle: async () => {}, kick() {}, wakeDriver() {},
      steer(message) {
        bus.emit('agent/inbox/inserted', {agent,message})
        if (timing === 'claimed') bus.emit('agent/inbox/claimed', {agent,message,turn:1})
        else inbox.nextStep.push(message)
      },
      followup(message) {
        this.status = 'running'
        bus.emit('agent/inbox/inserted', {agent,message})
        bus.emit('agent/inbox/claimed', {agent,message,turn:1})
        const offer = () => submit('change', () => { reservations++ })
        const answer = text => bus.emit('session/event', this.session, {
          type:'assistant/message', data:{turn:1,message:{content:[{type:'text',text}]}},
        })
        answer('old')
        if (timing !== 'late') accepted = offer()
        if (timing === 'claimed') answer('corrected')
        bus.emit('session/event', this.session, {type:'turn/end',data:{turn:1,reason:{kind:'completed'}}})
        if (timing === 'late') accepted = offer()
        this.status = 'idle'
      },
    }
    const ctx = {
      get: () => undefined, logger: () => ({ info() {}, warn() {}, error() {} }), on: bus.on,
      agents: {get: () => undefined, list: () => [], create: async opts => {
        await opts.setup(scoped, agent)
        return {agent, dispose: async () => {}}
      }},
      agentDefaultModel: { currentSelection: () => ({ provider:'deepseek',model:'deepseek-chat' }) },
      agentPresets: {defaultId:'standard',mount:async()=>{}}, sessions:{flush:async()=>{}},
    }
    const host = new DshHost(ctx, '/ws', 5000, { permission:'text-only' })
    const result = host.run({session_id:agent.id, created:false},'first',()=>{},new AbortController().signal,
      undefined,()=>{},5000,false,{onSteer: fn => { submit = fn }})
    if (timing === 'unclaimed') await assert.rejects(result, /prompt_discarded|session_turn_failed/)
    else assert.equal(await result,timing === 'late' ? 'old' : 'corrected')
    assert.equal(accepted,timing !== 'late')
    assert.equal(reservations,timing === 'late' ? 0 : 1)
    assert.equal(inbox.nextStep.length,0)
    assert.equal(submit,undefined)
  })
}

// Match the DSH driver's cancel(keepInbox) -> wake -> claim sequence.
// A full first answer here would be waste even if it never reached Octo.
async function interruptScenario(mode) {
  const bus = createEventBus()
  const inbox = makeFakeInbox()
  const ctrl = new AbortController()
  const scoped = {
    on: bus.on,
    get: name => name === 'tools' ? { restrict: () => () => {}, guard: () => () => {} } : undefined,
  }
  const events = { cancels: [], wakes: 0, claims: [], full: 0, reserved: 0, keep: [] }
  let submit, cause
  const session = { id: 'interrupt', seq: 1, header: { cwd: '/ws' } }
  const emit = (type, turn, info = {}) => bus.emit('session/event', session, {type,data:{turn,...info}})
  const answer = (turn,text,interrupted=false) => emit('assistant/message',turn,{
    interrupted,message:{content:[{type:'text',text}]},
  })
  const agent = {
    id:session.id, status:'idle', session, ctx:scoped, inbox, dispatch:{emit:bus.emit},
    whenIdle:async()=>{}, kick(){}, wakeDriver(){},
    cancel(reason,options) { cause=reason; events.cancels.push(reason.kind); events.keep.push(options?.keepInbox) },
    wake(){ events.wakes++ },
    steer(message){
      inbox.nextStep.push(message)
      bus.emit('agent/inbox/inserted',{agent,message})
    },
    followup(message){
      this.status='running'
      const claim=(m,turn)=>{
        events.claims.push(turn)
        bus.emit('agent/inbox/claimed',{agent,message:m,turn})
      }
      const stream=(type,chunk)=>bus.emit('agent/assistant-stream',{agent,frame:{type,turn:1,attemptId:'s:1',chunk}})
      const offer=()=>submit('revise',()=>events.reserved++)
      bus.emit('agent/inbox/inserted',{agent,message})
      claim(message,1)
      if(mode==='early') offer()
      stream('start')
      if(mode==='tool') stream('chunk',{type:'tool-call-delta'})
      if(mode==='finished') stream('chunk',{type:'finish'})
      if(mode==='ended') stream('end')
      if(mode==='text') stream('chunk',{type:'text-delta',text:'partial'})
      if(mode!=='early') offer()
      if(mode==='burst') offer()
      if(mode==='stop') ctrl.abort(new Error('external_stop'))
      if(mode==='stop') { this.status='idle'; return }
      let turn=1
      if(cause){
        if(mode==='text') answer(1,'partial',true)
        emit('turn/end',1,{reason:{kind:'aborted',reason:mode==='wrong'?{kind:'user'}:cause}})
        turn++
      }else{
        events.full++
        answer(1,'long obsolete answer')
      }
      for(const m of inbox.nextStep.splice(0)) claim(m,turn)
      emit('step/start',turn,{step:1})
      if (mode === 'repeat') {
        cause = undefined
        bus.emit('agent/assistant-stream', {agent, frame:{type:'start',turn,attemptId:'s:2'}})
        offer()
        if (cause) {
          emit('turn/end',turn,{reason:{kind:'aborted',reason:cause}})
          turn++
          for (const m of inbox.nextStep.splice(0)) claim(m,turn)
          emit('step/start',turn,{step:1})
        }
      }
      answer(turn,'corrected')
      emit('turn/end',turn,{reason:{kind:'completed'}})
      this.status='idle'
    },
  }
  if(mode==='unsupported') delete agent.wake
  const ctx = {
    get:()=>undefined,logger:()=>({info(){},warn(){},error(){}}),on:bus.on,
    agents:{get:()=>undefined,list:()=>[],create:async opts=>{
      await opts.setup(scoped,agent)
      return {agent,dispose:async()=>{}}
    }},
    agentDefaultModel:{currentSelection:()=>({provider:'deepseek',model:'deepseek-chat'})},
    agentPresets:{defaultId:'standard',mount:async()=>{}},sessions:{flush:async()=>{}},
  }
  if(mode==='borrowed'){
    ctx.agents.get=()=>agent
    ctx.agents.list=()=>[agent]
    ctx.agentPresets.composedPreset=()=>'standard'
  }
  const host = new DshHost(ctx,'/ws',5000,{permission:'text-only'})
  const result=host.run({session_id:agent.id,created:mode==='borrowed'},'first',()=>{},ctrl.signal,undefined,()=>{},5000,false,
    {onSteer:fn=>{submit=fn}})
  return {result,events,inbox}
}

it('successive corrections may interrupt separate streams on one session', async () => {
  const { result, events, inbox } = await interruptScenario('repeat')
  assert.equal(await result, 'corrected')
  assert.deepEqual(events.claims, [1, 2, 3])
  assert.deepEqual(events.cancels, ['hook', 'hook'])
  assert.deepEqual(events.keep, [true, true])
  assert.equal(events.wakes, 2)
  assert.equal(inbox.nextStep.length, 0)
})

for(const mode of ['early','thinking','text','burst','tool','ended','finished','borrowed','unsupported','wrong','stop']){
  it('steer preemption '+mode, async()=>{
    const {result,events,inbox}=await interruptScenario(mode)
    if(mode==='wrong'||mode==='stop'){
      await assert.rejects(result)
      assert.equal(inbox.nextStep.length,0)
      return
    }
    assert.equal(await result,'corrected')
    const cut=!['tool','ended','finished','borrowed','unsupported'].includes(mode)
    assert.equal(events.full,cut?0:1)
    assert.deepEqual(events.cancels,cut?['hook']:[])
    assert.deepEqual(events.keep,cut?[true]:[])
    assert.equal(events.wakes,cut?1:0)
    assert.equal(events.reserved,mode==='burst'?2:1)
    assert.deepEqual(events.claims,mode==='burst'?[1,2,2]:[1,cut?2:1])
  })
}
