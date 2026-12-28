import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { setImmediate as nextTick } from 'node:timers/promises'
import { API_BASE, SseBus, createGatewayHandler } from '../src/api/index.ts'
import { StudioStore } from '../src/web/store/sse-store.ts'

const snapshot = (version, conversations = []) => ({
  version, conversations, accounts: [], accountRevision: 'r', uiVersion: 'ui',
  canManage: true, credentialAvailable: true, server: {},
})
const updated = (version, name = 'new') => ({
  type: 'conversation.updated', version, ts: version,
  conversation: { id: 'a', updatedAt: version, name },
})
const reply = (version) => ({ data: snapshot(version), notModified: false, etag: '"v' + version + '"' })

test('an old overview cannot roll back a live conversation update', async () => {
  const store = new StudioStore(snapshot(7))
  const flight = store.refresh({ fetchOverview: async () => reply(7) })
  store.dispatchEvent(updated(8))
  await flight
  assert.deepEqual([store.getState().version, store.getState().conversationIds], [8, ['a']])
})

test('late and duplicate events cannot replace a newer conversation', () => {
  const store = new StudioStore(snapshot(7))
  store.dispatchEvent(updated(8))
  store.dispatchEvent(updated(7, 'old'))
  store.dispatchEvent(updated(8, 'duplicate'))
  assert.equal(store.getState().conversationsById.a.name, 'new')
})

test('a version gap needs a snapshot, even when an earlier GET finishes with 304', async () => {
  const store = new StudioStore(snapshot(7))
  const flight = store.refresh({ fetchOverview: async () => ({ notModified: true, etag: '"old"' }) })
  store.dispatchEvent(updated(9))
  await flight
  assert.equal(store.getState().stale, true)
  await store.refresh({ fetchOverview: async ({ etag }) => {
    assert.equal(etag, undefined)
    return reply(9)
  } })
  assert.equal(store.getState().stale, false)
})

test('a restarted server invalidates in-flight snapshots from the old stream', async () => {
  const store = new StudioStore(snapshot(7))
  const flight = store.refresh({ fetchOverview: async () => reply(9) })
  store.dispatchEvent({ type: 'ready', version: 1, ts: 1 })
  await flight
  assert.equal(store.getState().stale, true)
  await store.refresh({ fetchOverview: async () => reply(1) })
  assert.equal(store.getState().version, 1)
  assert.equal(store.getState().stale, false)
})

test('a GET-only client recovers after version reset when no deltas arrived during the request', async () => {
  const store = new StudioStore(snapshot(7))
  await store.refresh({ fetchOverview: async () => reply(1) })
  assert.equal(store.getState().version, 1)
})

test('a cold GET overlapped by live events must not lose the initial account snapshot', async () => {
  const store = new StudioStore()
  const api = { fetchOverview: async () => reply(7) }
  const flight = store.refresh(api)
  store.dispatchEvent({ type: 'ready', version: 7, ts: 1 })
  store.dispatchEvent(updated(8))
  await flight
  assert.equal(store.getState().version, 8)
  assert.equal(store.getState().stale, true)
  await store.refresh({ fetchOverview: async () => ({
    ...reply(8), data: { ...snapshot(8, [updated(8).conversation]), accounts: [{ id: 'bot' }] },
  }) })
  assert.equal(store.getState().stale, false)
  assert.deepEqual(store.getState().accountIds, ['bot'])
  assert.deepEqual(store.getState().conversationIds, ['a'])
})

function serveEvents(t) {
  const original = globalThis.EventSource
  let stream
  class Events extends EventEmitter {
    constructor() { super(); stream = this }
    addEventListener(type, cb) { this.on(type, cb) }
    close() {}
  }
  globalThis.EventSource = Events
  t.after(() => { globalThis.EventSource = original })
  return () => stream
}

test('a reconnect at the same version also revalidates the snapshot', async (t) => {
  const current = serveEvents(t)
  const store = new StudioStore(snapshot(7))
  let reads = 0
  const disconnect = store.connect({ basePath: API_BASE, fetchOverview: async () => { reads++; return reply(7) } })
  t.after(disconnect)
  const stream = current()
  const ready = () => stream.emit('ready', { data: '{"type":"ready","version":7,"ts":1}' })
  ready()
  await nextTick()
  const prior = reads
  stream.onerror()
  stream.onopen()
  ready()
  await nextTick()
  assert.equal(reads - prior, 1)
})

test('a second overlap during cold revalidation gets one coalesced catch-up GET', async (t) => {
  const current = serveEvents(t)
  const store = new StudioStore()
  const requests = []
  const disconnect = store.connect({
    basePath: API_BASE,
    fetchOverview: () => new Promise((resolve) => requests.push(resolve)),
  })
  t.after(disconnect)
  const emit = (event) => current().emit(event.type, { data: JSON.stringify(event) })
  emit({ type: 'ready', version: 7, ts: 1 })
  emit(updated(8))
  requests[0](reply(7))
  await nextTick()
  assert.equal(requests.length, 2)
  for (let i = 9; i <= 108; i++) emit(updated(i))
  requests[1](reply(8))
  await nextTick()
  assert.equal(requests.length, 3)
  requests[2]({ ...reply(108), data: { ...snapshot(108, [updated(108).conversation]), accounts: [{ id: 'bot' }] } })
  await nextTick()
  const { loading, stale, accountIds, version } = store.getState()
  assert.deepEqual([requests.length, loading, stale, accountIds, version], [3, false, false, ['bot'], 108])
})

test('an aborted refresh does not apply data or cancel the next consumer', async () => {
  const store = new StudioStore(snapshot(7))
  const old = new AbortController()
  const versions = []
  store.subscribe(() => versions.push(store.getState().version))
  const first = store.refresh({ fetchOverview: async () => reply(8) }, { signal: old.signal })
  const second = store.refresh({ fetchOverview: async () => reply(9) }, { force: true })
  old.abort()
  await Promise.all([first, second])
  assert.deepEqual(versions, [9])
})

test('a lagging snapshot without new live events never spins or holds the loading screen', async (t) => {
  const current = serveEvents(t)
  const store = new StudioStore()
  let reads = 0
  const disconnect = store.connect({
    basePath: API_BASE,
    fetchOverview: async () => {
      if (++reads > 4) throw new Error('retry loop')
      return reply(7)
    },
  })
  t.after(disconnect)
  current().emit('ready', { data: '{"type":"ready","version":7,"ts":1}' })
  current().emit('conversation.updated', { data: JSON.stringify(updated(8)) })
  await nextTick()
  assert.deepEqual([reads, store.getState().loading, store.getState().stale], [2, false, true])
})

function response() {
  const res = new EventEmitter()
  res.frames = []
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers }
  res.write = (frame) => { res.frames.push(frame); return !res.blocked }
  res.end = (body) => { res.body = body; res.writableEnded = true; res.emit('close') }
  return res
}

test('backpressure pauses only the slow SSE stream and resumes with one resync marker', (t) => {
  const bus = new SseBus()
  t.after(() => bus.close())
  const slow = response()
  const fast = response()
  bus.attach(new EventEmitter(), slow, 7)
  bus.attach(new EventEmitter(), fast, 7)
  slow.blocked = true
  for (let version = 8; version < 108; version++) bus.publish(updated(version))
  assert.equal(slow.frames.length, 2)
  assert.equal(fast.frames.length, 101)
  slow.blocked = false
  slow.emit('drain')
  assert.equal(slow.frames.length, 3)
  assert.match(slow.frames.at(-1), /event: snapshot\.stale\n/)
  assert.match(slow.frames.at(-1), /"version":107/)
  slow.blocked = true
  bus.publish(updated(108))
  slow.emit('close')
  assert.equal(slow.listenerCount('drain'), 0)
  assert.equal(bus.clientCount, 1)
})

function overviewGateway(app, assetLoader = async () => ({ js: 'local', css: 'local' })) {
  const handle = createGatewayHandler(undefined, () => undefined, app, new SseBus(), {
    assetLoader,
  })
  return async (etag) => {
    const res = response()
    await handle({ url: API_BASE, headers: { 'if-none-match': etag } }, res, { principal: { kind: 'owner', id: 'owner' } })
    return res
  }
}

test('a snapshot taken before a concurrent event never receives its successor’s ETag', async () => {
  let version = 7
  const read = overviewGateway({
    get overviewVersion() { return version },
    overview() { const data = snapshot(version); version = 8; return data },
  })
  const before = await read()
  assert.equal(before.status, 200)
  assert.equal(JSON.parse(before.body).version, 7)
  const after = await read(before.headers.ETag)
  assert.equal(after.status, 200)
  assert.equal(JSON.parse(after.body).version, 8)
})

test('a changed representation invalidates its ETag even at the same version', async () => {
  let rows = []
  const read = overviewGateway({ overview: () => snapshot(7, rows) })
  const first = await read()
  assert.equal(first.status, 200)
  assert.equal((await read(first.headers.ETag)).status, 304)
  rows = [updated(7).conversation]
  const second = await read(first.headers.ETag)
  assert.equal(second.status, 200)
  assert.notEqual(second.headers.ETag, first.headers.ETag)
  assert.equal((await read(second.headers.ETag)).status, 304)
})

test('ETag exposes neither untrusted fallback text nor changes limited to redacted values', async () => {
  let suffix = 'first'
  const read = overviewGateway({
    overview: () => ({ ...snapshot(7), uiVersion: 'bf_placeholder_' + suffix }),
  }, () => null)
  const first = await read()
  assert.equal(first.status, 200)
  assert.ok(!first.body.includes('placeholder'))
  assert.ok(!first.headers.ETag.includes('placeholder'))
  suffix = 'second'
  assert.equal((await read(first.headers.ETag)).status, 304)
})
