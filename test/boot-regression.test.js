import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { apply, BotSupervisor } from '../src/index.ts'
import { RuntimeDb } from '../src/infra/sqlite/index.ts'

async function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'octo-boot-'))
  const secret = 'bf_' + 'x'.repeat(36)
  const stores = []
  const vault = new Map()
  const settings = {
    dataDir,
    ctx: { on() {}, logger: () => ({ info() {} }) },
    disableRealtime: true,
    credentials: {
      set(key, value) { vault.set(key, value) },
      resolve: (key) => vault.get(key),
      unset(key) { vault.delete(key) },
    },
    fetchImpl: async () => Response.json({ bot_uid: 'test_bot', space_id: 'test_space' }),
    createRuntimeDb: () => {
      const db = new RuntimeDb(':memory:', 'test_bot')
      stores.push(db)
      return db
    },
    createDshHost: () => ({}),
  }
  const seed = new BotSupervisor(settings)
  const { account } = await seed.createAccount({
    revision: seed.overview().accountRevision,
    account: { label: 'Test', token: secret, cwd: dataDir },
  })
  await seed.stop()
  let supervisor
  const open = () => (supervisor = new BotSupervisor(settings))
  t.after(async () => {
    await supervisor?.stop()
    for (const store of stores) store.close()
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 })
  })
  return { open, id: account.id, settings, stores, secret, vault }
}

test('concurrent starts share one credential lookup, identity check and runtime', async (t) => {
  const { open, id, settings, stores } = await fixture(t)
  const vault = t.mock.method(settings.credentials, 'resolve')
  const identify = t.mock.method(settings, 'fetchImpl')
  const sup = open()
  const [, one, two] = await Promise.all([sup.start(), sup.startAccount(id), sup.startAccount(id)])
  assert.deepEqual([vault.mock.callCount(), identify.mock.callCount(), stores.length], [1, 1, 1])
  assert.ok(one && one === two && one === sup.getRuntime(id))
})

test('a cold start uses one account list plus one per-account revision check', async (t) => {
  const { open, id } = await fixture(t)
  const sup = open()
  const list = t.mock.method(sup.registryDb, 'listAccounts')
  const lookup = t.mock.method(sup.registryDb, 'getAccount')
  await sup.start()
  assert.ok(sup.getRuntime(id))
  assert.deepEqual([list.mock.callCount(), lookup.mock.callCount()], [1, 1])
})

test('a disabled account stays disabled when the pending credential resolves', async (t) => {
  const { open, id, settings, secret, stores } = await fixture(t)
  const vault = Promise.withResolvers()
  settings.credentials.resolve = () => vault.promise
  const sup = open()
  const boot = sup.start()
  await sup.updateAccount(id, { revision: sup.registry.requireEntry(id).revision, account: { enabled: false } })
  vault.resolve(secret)
  await boot
  assert.equal(stores.length, 0)
  assert.ok(!sup.getRuntime(id))
  assert.equal(sup.overview().accounts[0].status, 'disabled')
})

test('a startup honors channel policy changed during the identity lookup', async (t) => {
  const { open, id, settings } = await fixture(t)
  const entered = Promise.withResolvers()
  const held = Promise.withResolvers()
  const response = settings.fetchImpl
  settings.fetchImpl = async () => {
    entered.resolve()
    await held.promise
    return response()
  }
  const sup = open()
  const boot = sup.start()
  await entered.promise
  const updated = await sup.saveAccountRules(id, {
    revision: sup.registry.requireEntry(id).revision,
    settings: { channelPolicy: 'allowlist', allowedGroupIds: [] },
  })
  held.resolve()
  await boot
  assert.equal(sup.getRuntime(id)?.entry.account.channelPolicy, 'allowlist')
  assert.equal(sup.getRuntime(id)?.entry.revision, updated.revision)
})

test('stop cancels an in-flight identity lookup even if fetch ignores the signal', async (t) => {
  const { open, id, settings, stores } = await fixture(t)
  const entered = Promise.withResolvers()
  const held = Promise.withResolvers()
  const response = settings.fetchImpl
  settings.fetchImpl = async (_url, { signal }) => {
    entered.resolve(signal)
    await held.promise
    return response()
  }
  const sup = open()
  const boot = sup.start()
  const signal = await entered.promise
  await sup.stop(100)
  held.resolve()
  await boot
  await tick()
  assert.deepEqual({ aborted: signal.aborted, active: !!sup.getRuntime(id), opened: stores.length },
    { aborted: true, active: false, opened: 0 })
})

test('a canceled startup cannot replace a newer runtime on the same account', async (t) => {
  const { open, id, settings, stores } = await fixture(t)
  const entered = Promise.withResolvers()
  const held = Promise.withResolvers()
  const response = settings.fetchImpl
  let first = true
  settings.fetchImpl = async (_url, { signal }) => {
    if (!first) return response()
    first = false
    entered.resolve(signal)
    await held.promise
    return response()
  }
  const sup = open()
  const boot = sup.start()
  const previousSignal = await entered.promise
  await sup.stopAccount(id)
  const restart = sup.startAccount(id)
  await tick()
  held.resolve()
  const next = await restart
  await boot
  await tick()
  assert.ok(previousSignal.aborted)
  assert.equal(stores.length, 1)
  assert.ok(next && next === sup.getRuntime(id))
})

test('Cordis disposal does not wait for a non-cancelable credentials provider', async (t) => {
  const { settings, secret, stores } = await fixture(t)
  const held = Promise.withResolvers()
  const entered = Promise.withResolvers()
  let dispose
  settings.ctx.effect = (effect) => { dispose = effect() }
  settings.credentials.resolve = () => {
    entered.resolve()
    return held.promise
  }
  apply(settings.ctx, settings)
  await entered.promise
  let disposed = false
  const stopping = dispose().then(() => { disposed = true })
  await tick()
  const beforeRelease = disposed
  held.resolve(secret)
  await stopping
  await tick()
  assert.deepEqual({ beforeRelease, opened: stores.length }, { beforeRelease: true, opened: 0 })
})

test('failed host construction leaves no open SQLite handle and permits a fresh start', async (t) => {
  const { open, id, settings, stores } = await fixture(t)
  let fail = true
  settings.createDshHost = () => {
    if (fail) throw new Error('simulated_host_error')
    return {}
  }
  const sup = open()
  await sup.start()
  assert.ok(!sup.getRuntime(id))
  assert.equal(stores.filter((s) => s.db.isOpen).length, 0)
  fail = false
  assert.ok(await sup.startAccount(id))
  assert.equal(stores.filter((s) => s.db.isOpen).length, 1)
})

test('a runtime store open error marks the account faulted and permits retry', async (t) => {
  const { open, id, settings } = await fixture(t)
  const create = settings.createRuntimeDb
  let fail = true
  settings.createRuntimeDb = () => {
    if (fail) throw new Error('simulated_store_error')
    return create()
  }
  const sup = open()
  await sup.start()
  assert.ok(!sup.getRuntime(id))
  assert.equal(sup.overview().accounts[0].status, 'faulted')
  fail = false
  assert.ok(await sup.startAccount(id))
  assert.equal(sup.overview().accounts[0].status, 'online')
})

async function draining(t) {
  const { open, id, stores } = await fixture(t)
  const sup = open()
  await sup.start()
  const old = sup.getRuntime(id)
  const held = Promise.withResolvers()
  old.realtimeTask = held.promise
  return { sup, id, stores, old, release: held.resolve }
}

test('concurrent stops revoke, drain and close once without exposing a stale runtime', async (t) => {
  const { sup, id, old, release } = await draining(t)
  const close = t.mock.method(old.store, 'close')
  const drain = t.mock.method(old.recovery, 'stop')
  const stops = [sup.stopAccount(id), sup.stopAccount(id)]
  const visible = !!sup.getRuntime(id)
  release()
  await Promise.all(stops)
  assert.deepEqual([visible, drain.mock.callCount(), close.mock.callCount()], [false, 1, 1])
})

test('immediate re-enable waits for the old runtime to close and opens one replacement', async (t) => {
  const { sup, id, old, stores, release } = await draining(t)
  const disable = sup.setAccountEnabled(id, false)
  const enable = sup.setAccountEnabled(id, true)
  const start = sup.startAccount(id)
  await tick()
  const beforeDrain = stores.length
  release()
  const [, , next] = await Promise.all([disable, enable, start])
  assert.deepEqual([beforeDrain, stores.length, !!sup.getRuntime(id), next === old], [1, 2, true, false])
  assert.ok(next === sup.getRuntime(id) && next.store.db.isOpen)
  assert.equal(old.store.db.isOpen, false)
})

test('a later stop cancels a pending restart while the original runtime drains', async (t) => {
  const { sup, id, stores, release } = await draining(t)
  const stopping = sup.stopAccount(id)
  const restart = sup.startAccount(id)
  const finalStop = sup.stopAccount(id)
  release()
  const [, next] = await Promise.all([stopping, restart, finalStop])
  assert.deepEqual([!!next, !!sup.getRuntime(id), stores.length], [false, false, 1])
})

test('plugin shutdown cancels pending restarts and ignores later launches', async (t) => {
  const { sup, id, old, stores, release } = await draining(t)
  const stop = sup.stopAccount(id)
  const restart = sup.startAccount(id)
  const shutdown = sup.stop()
  const late = sup.startAccount(id)
  release()
  const [, next, , last] = await Promise.all([stop, restart, shutdown, late])
  assert.deepEqual([!!next, !!last, stores.length, !!sup.getRuntime(id), old.store.db.isOpen],
    [false, false, 1, false, false])
  assert.ok(!(await sup.startAccount(id)))
})

test('deadline settles unfinished turns once, and late results cannot decrement new turns', async (t) => {
  const { sup, id, old, release } = await draining(t)
  const telemetry = old.telemetry
  const abandoned = telemetry.beginTurn()
  const fallback = setTimeout(release, 1000)
  try {
    await sup.stopAccount(id, 5)
    const m = telemetry.metrics()
    const fresh = telemetry.beginTurn()
    abandoned.finish('succeeded')
    assert.deepEqual([m.activeTurns, m.turnsStopped, telemetry.metrics().activeTurns, telemetry.metrics().turnsSucceeded],
      [0, 1, 1, 0])
    fresh.finish('succeeded')
    assert.equal(telemetry.metrics().turnsTotal, 2)
  } finally {
    clearTimeout(fallback)
    release()
  }
})

test('a stale remove cannot revoke the active account', async (t) => {
  const { open, id } = await fixture(t)
  const sup = open()
  await sup.start()
  const rt = sup.getRuntime(id)
  await assert.rejects(sup.removeAccount(id, 'stale'), { code: 'account_changed' })
  assert.ok(sup.getRuntime(id) === rt && !rt.scheduler.stopped && rt.store.db.isOpen)
})

test('a failed close is reported, quarantined and retried before switching runtimes', async (t) => {
  const { open, id, stores } = await fixture(t)
  const sup = open()
  await sup.start()
  const { store } = sup.getRuntime(id)
  const close = t.mock.method(store, 'close')
  close.mock.mockImplementationOnce(() => { throw new Error('busy') })
  await assert.rejects(sup.stop(), /busy/)
  assert.ok(!sup.getRuntime(id) && store.db.isOpen)
  assert.ok(!(await sup.startAccount(id)))
  await sup.stop()
  assert.deepEqual([close.mock.callCount(), store.db.isOpen, stores.length], [2, false, 1])
})

test('a shorter shutdown deadline also bounds an existing per-account drain', async (t) => {
  const { sup, id, old, release } = await draining(t)
  const close = t.mock.method(old.store, 'close')
  const fallback = setTimeout(release, 1000)
  try {
    let complete = false
    const first = sup.stopAccount(id).then(() => { complete = true })
    await sup.stop(5)
    const beforeRelease = complete
    release()
    await first
    assert.deepEqual([beforeRelease, close.mock.callCount()], [true, 1])
  } finally {
    clearTimeout(fallback)
    release()
  }
})

test('host and permission changes rebuild once each while display-only updates stay live', async (t) => {
  const { open, id, settings, stores, vault } = await fixture(t)
  settings.createDshHost = ({ account }) => ({ snapshot: account })
  const sup = open()
  await sup.start()
  const patch = (account) => sup.updateAccount(id, { revision: sup.registry.requireEntry(id).revision, account })
  const initial = sup.getRuntime(id)
  await patch({ label: 'Renamed' })
  assert.ok(initial === sup.getRuntime(id))
  const steps = [
    { cwd: join(settings.dataDir, 'alternate') },
    { provider: 'fixture', model: 'one' }, { model: 'two' }, { reasoningEffort: 'high' },
    { agentPreset: 'standard' }, { permission: 'default' }, { permission: 'text-only' },
    { toolScope: 'owner' }, { allowFiles: true }, { allowFiles: false },
    { token: 'bf_' + 'y'.repeat(36) },
    { timeoutMs: 2000 },
  ]
  let replaced = 0
  for (const step of steps) {
    const last = sup.getRuntime(id)
    if (step.timeoutMs) await sup.saveAccountRules(id, { settings: step, revision: last.entry.revision })
    else await patch(step)
    const next = sup.getRuntime(id)
    if (last !== next && next && !last.store.db.isOpen && next.store.db.isOpen && last.scheduler.stopped) {
      replaced++
      assert.deepEqual(next.dsh.snapshot, next.entry.account)
    }
  }
  assert.deepEqual([replaced, stores.length, vault.size], [steps.length, 1 + steps.length, 1])
  assert.ok(sup.getRuntime(id).token === steps.at(-2).token)
})

test('a losing credential edit never changes the winner’s secret', async (t) => {
  const { open, id, settings, vault, secret } = await fixture(t)
  const entered = Promise.withResolvers()
  const held = Promise.withResolvers()
  const response = settings.fetchImpl
  settings.fetchImpl = async () => {
    entered.resolve()
    await held.promise
    return response()
  }
  const sup = open()
  const revision = sup.registry.requireEntry(id).revision
  const edit = sup.updateAccount(id, { revision, account: { token: 'bf_' + 'y'.repeat(36) } })
  await entered.promise
  await sup.updateAccount(id, { revision, account: { label: 'winner' } })
  held.resolve()
  await assert.rejects(edit, { code: 'account_changed' })
  const token = await sup.registry.resolveToken(sup.registry.requireEntry(id))
  assert.deepEqual([token === secret, vault.size], [true, 1])
})

test('credential rotation cannot move the existing bot to another space', async (t) => {
  const { open, id, settings, secret } = await fixture(t)
  settings.fetchImpl = async () => Response.json({ bot_uid: 'test_bot', space_id: 'other_space' })
  const sup = open()
  await assert.rejects(sup.updateAccount(id, {
    revision: sup.registry.requireEntry(id).revision, account: { token: 'bf_' + 'y'.repeat(36) },
  }), { code: 'bot_identity_mismatch' })
  assert.ok((await sup.registry.resolveToken(sup.registry.requireEntry(id))) === secret)
})

for (const canUnset of [true, false]) {
  test(`a revision lost during vault.set preserves the committed token (unset=${canUnset})`, async (t) => {
    const { open, id, settings, vault, secret } = await fixture(t)
    if (!canUnset) delete settings.credentials.unset
    const entered = Promise.withResolvers()
    const held = Promise.withResolvers()
    settings.credentials.set = async (key, value) => {
      vault.set(key, value)
      entered.resolve()
      await held.promise
    }
    const sup = open()
    const revision = sup.registry.requireEntry(id).revision
    const edit = sup.updateAccount(id, { revision, account: { token: 'bf_' + 'y'.repeat(36) } })
    await entered.promise
    const beforeCommit = (await sup.registry.resolveToken(sup.registry.requireEntry(id))) === secret
    await sup.updateAccount(id, { revision, account: { label: 'winner' } })
    held.resolve()
    await assert.rejects(edit, { code: 'account_changed' })
    const token = await sup.registry.resolveToken(sup.registry.requireEntry(id))
    assert.deepEqual([beforeCommit, token === secret, vault.size], [true, true, 1])
  })
}

test('a synchronous stop on the connected event cannot reactivate recovery', async (t) => {
  const { open, id } = await fixture(t)
  const sup = open()
  let stopping
  let recovery
  sup.subscribeEvents((event) => {
    if (event.type === 'account.status' && event.status === 'online') {
      recovery = t.mock.method(sup.getRuntime(id).recovery, 'start')
      stopping = sup.stopAccount(id)
    }
  })
  const launched = await sup.startAccount(id)
  await stopping
  assert.deepEqual([!!launched, !!sup.getRuntime(id), recovery.mock.callCount()], [false, false, 0])
})
