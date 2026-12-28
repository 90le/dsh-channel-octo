import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { BotSupervisor } from '../src/app/index.ts'
import { API_BASE, createGatewayHandler, SseBus } from '../src/api/index.ts'
import { RuntimeDb } from '../src/infra/sqlite/index.ts'
import { ReviewListResponseSchema } from '../src/contracts/index.ts'
import { createApiClient } from '../src/web/store/api-client.ts'
import { makeTranslator } from '../src/web/i18n/index.ts'
import * as studio from '../src/web/store/sse-store.ts'

function add(db, id, issue = 'never_started', text = 'not-for-the-ui') {
  const { seq } = db.addJob(String(id), { messageId: String(id), messageSeq: id, sender: 'user_1', text })
  db.reviewJob(seq, issue)
  return seq
}

test('bounded review query projects no private payloads and preserves strict eligibility', t => {
  const db = new RuntimeDb(':memory:', 'test_bot')
  t.after(() => db.close())
  const issues = ['never_started', 'send_partial', 'send_unconfirmed', 'delivery_incomplete:1/3', 'interrupted_ready', 'never_started', 'never_started', 'never_started']
  issues.forEach((issue, i) => add(db, i + 1, issue, i === 5 ? '' : 'private text'))
  db.db.exec("UPDATE jobs SET attempts=1 WHERE seq=7; UPDATE jobs SET result_id='123' WHERE seq=8")
  const all = db.stmts.allRows.bind(db.stmts)
  const projections = []
  t.mock.method(db.stmts, 'allRows', (...args) => {
    const rows = all(...args)
    projections.push(Object.keys(rows[0] ?? {}))
    return rows
  })
  const reviews = db.listReviewJobs()
  assert.deepEqual(reviews.filter(r => r.canRequeue).map(r => r.seq), [1])
  assert.equal(projections.length, 1)
  assert.deepEqual(projections[0].filter(k => ['input', 'metadata', 'reply', 'result_id'].includes(k)), [])
  for (let i = 2; i <= issues.length; i++) assert.equal(db.requeueReviewJob(i).refused, true)
  assert.equal(db.requeueReviewJob(1).ok, true)
})

test('review pages preserve limit and offset and seek strictly before seq', t => {
  const db = new RuntimeDb(':memory:', 'test_bot')
  t.after(() => db.close())
  for (let i = 1; i <= 205; i++) add(db, i)
  assert.equal(db.listReviewJobs({ limit: 300 }).length, 200)
  assert.deepEqual(db.listReviewJobs({ limit: 2, offset: 3 }).map(r => r.seq), [202, 201])
  assert.deepEqual(db.listReviewJobs({ limit: 2, beforeSeq: 42 }).map(r => r.seq), [41, 40])
  assert.deepEqual(db.listReviewJobs({ beforeSeq: 1 }), [])
})

test('review totals stop at the existing cap and become exact after disposal', t => {
  const db = new RuntimeDb(':memory:', 'test_bot')
  t.after(() => db.close())
  for (let i = 1; i <= 250; i++) add(db, i)
  assert.equal(db.reviewCount(), 200)
  for (let i = 1; i <= 49; i++) db.archiveReviewJob(i)
  db.dismissReviewJob(50)
  assert.equal(db.reviewCount(), 200)
  db.requeueReviewJob(51)
  assert.equal(db.reviewCount(), 199)
})

test('only capped accounts make a combined review total a lower bound', () => {
  const label = values => studio.selectKpiTotals({
    accountIds: Object.keys(values),
    accountsById: values.map(reviewCount => ({ metrics: { reviewCount } })),
  }).reviewCountLabel
  assert.equal(label([125, 125]), '250')
  assert.equal(label([200, 50]), '≥250')
  assert.equal(label([200, 200]), '≥400')
  assert.equal(studio.formatReviewCount(200), '≥200')
  assert.equal(studio.formatReviewCount(199), '199')
})

test('a full page never scans for an extra row and an empty older page terminates', t => {
  const db = new RuntimeDb(':memory:', 'test_bot')
  t.after(() => db.close())
  db.addJob('1', { sender: 'x', messageId: '1', text: 'unrelated' })
  for (let i = 2; i <= 51; i++) add(db, i)
  const page = db.listReviewPage()
  assert.equal(page.nextBeforeSeq, 2)
  assert.deepEqual(db.listReviewPage({ beforeSeq: 2 }), { items: [] })
})

test('authenticated review API pages remain distinct after concurrent inserts, archival and account switches', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'octo-review-pages-'))
  const vault = new Map()
  let bot = 'bot_one'
  const ctx = { get: service => service === 'connection' ? { admit: () => ({ peer: { principal: { kind: 'owner' } } }) } : undefined }
  const supervisor = new BotSupervisor({
    ctx, dataDir, disableRealtime: true, createDshHost: () => ({}),
    credentials: { set: async (k,v) => vault.set(k,v), resolve: async k => vault.get(k) },
    fetchImpl: async () => Response.json({ bot_uid: bot, owner_uid: 'owner', space_id: 'space_1' }),
  })
  const bus = new SseBus()
  const handler = createGatewayHandler(ctx, () => ctx, supervisor, bus)
  const server = createServer((req, res) => void handler(req, res))
  t.after(async () => {
    server.close()
    bus.close()
    await supervisor.stop()
    rmSync(dataDir, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const basePath = 'http://127.0.0.1:' + server.address().port + API_BASE
  const api = createApiClient({ basePath })
  await supervisor.start()
  async function create(name) {
    bot = name
    const response = await supervisor.createAccount({ revision: supervisor.overview().accountRevision,
      account: { label: name, token: 'bf_' + name.repeat(6), cwd: dataDir } })
    return supervisor.getRuntime(response.account.id)
  }
  const a = await create('bot_one')
  const b = await create('bot_two')
  for (let i = 1; i <= 101; i++) add(a.store, i)
  add(b.store, 999)
  const path = basePath + '/accounts/' + a.accountId + '/reviews'
  const invalid = await fetch(path + '?beforeSeq=52')
  assert.equal(invalid.status, 403)
  assert.equal(invalid.headers.get('cache-control'), 'no-store')
  const first = await api.fetchReviews(a.accountId)
  assert.equal(first.items.length, 50)
  assert.equal(first.nextBeforeSeq, 52)
  assert.equal(ReviewListResponseSchema.safeParse(first).ok, true)
  add(a.store, 102)
  a.store.archiveReviewJob(77)
  const second = await api.fetchReviews(a.accountId, undefined, first.nextBeforeSeq)
  assert.equal(second.items[0].seq, 51)
  assert.equal(second.nextBeforeSeq, 2)
  const last = await api.fetchReviews(a.accountId, undefined, second.nextBeforeSeq)
  assert.deepEqual(last.items.map(r => r.seq), [1])
  assert.equal(last.nextBeforeSeq, undefined)
  assert.equal(new Set([...first.items,...second.items,...last.items].map(r => r.seq)).size, 101)
  assert.deepEqual((await api.fetchReviews(b.accountId)).items.map(r => r.messageId), ['999'])
  assert.equal((await api.fetchReviews(a.accountId)).items[0].seq, 102)
  const headers = { 'X-DSH-Octo-Client': '1' }
  const denied = await fetch(path + '?beforeSeq=52', { headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' } })
  assert.equal(denied.status, 403)
  for (const bad of ['0', '-1', '1.25', '1e3', '', '9007199254740992', '2&beforeSeq=3']) {
    const res = await fetch(path + '?beforeSeq=' + bad, { headers })
    assert.equal(res.status, 400, bad)
    assert.equal((await res.json()).error, 'invalid_review_seq')
  }
})

test('review UI labels partial delivery, never shows previous-account rows, and requests older pages only on click', async () => {
  const bundle = buildSync({
    entryPoints: [fileURLToPath(new URL('../src/web/views/OpsEcoView.tsx', import.meta.url))],
    bundle: true, write: false, jsx: 'automatic', format: 'cjs', external: ['react', 'react/jsx-runtime', '../store/hooks.ts'],
  }).outputFiles[0].text
  const jsx = (type, props) => ({ type, ...props })
  let pos, query, accountId = 'a'
  const states = [], calls = []
  const initial = {
    accountId, nextBeforeSeq: 7,
    items: ['delivery_incomplete:1/3', 'send_partial', 'send_unconfirmed', 'interrupted_ready', 'delivery_state_unconfirmed'].map((issue,i) => ({
      seq: 10-i, messageId: 'm'+i, channelId: 'private-route', issue, attempts: 1, hasResultId: i < 2, canRequeue: false,
    })),
  }
  const hooks = {
    jsx, jsxs: jsx, useEffect() {}, useRef: current => ({ current }),
    useState: init => { const i = pos++; if (!(i in states)) states[i] = init; return [states[i], v => { states[i] = v }] },
    useMutation: () => ({}),
    useQuery: fetcher => ++query === 2 ? { data: initial, fetcher } : { data: { accountId: 'a', metrics: { reviewCount: 200 } } },
  }
  const module = {}
  runInNewContext(bundle, { module, require: () => hooks })
  const api = { fetchReviews: async (id, signal, before) => { calls.push([id, before]); return initial } }
  let fetcher
  function render(lang = 'zh') {
    pos = query = 0
    const useQuery = hooks.useQuery
    hooks.useQuery = cb => { const r = useQuery(cb); if (r.fetcher) fetcher = cb; return r }
    const tree = module.exports.OpsEcoView({
      t: makeTranslator(lang), lang, api, accounts: [], activeAccount: { id: accountId, metrics: { reviewCount: accountId === 'a' ? 200 : 1 } },
      server: { default: 'https://example.invalid' }, canManage: true,
    })
    hooks.useQuery = useQuery
    function walk(node) {
      if (Array.isArray(node)) return node.flatMap(walk)
      if (node && typeof node === 'object') return [node, ...walk(node.children), ...walk(node.actions)]
      return []
    }
    return walk(tree)
  }
  const zh = render()
  assert.ok(zh.some(n => n.type === 'dd' && n.children === '≥200'))
  assert.ok(zh.some(n => typeof n.children === 'string' && /1.*3.*核对/.test(n.children)))
  assert.equal(zh.filter(n => n.children === '安全重入队' && n.disabled).length, 5)
  assert.ok(zh.some(n => typeof n.children === 'string' && /平台已确认.*不要重发/.test(n.children)))
  assert.ok(render('en').some(n => typeof n.children === 'string' && /1.*3.*check/i.test(n.children)))
  assert.equal(calls.length, 0)
  zh.find(n => n.children === '更早记录').onClick()
  const older = render()
  await fetcher()
  assert.deepEqual(calls, [['a', 7]])
  older.find(n => n.children === '返回最新').onClick()
  render()
  await fetcher()
  assert.deepEqual(calls[1], ['a', undefined])
  zh.find(n => n.children === '更早记录').onClick()
  accountId = 'b'
  const switched = render()
  await fetcher()
  assert.deepEqual(calls[2], ['b', undefined])
  assert.equal(switched.some(n => n.children === '安全重入队'), false)
  assert.ok(switched.some(n => n.type === 'dd' && n.children === '1'))
  assert.equal(switched.some(n => n.type === 'dd' && n.children === '≥200'), false)
})
