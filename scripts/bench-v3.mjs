/** Local component measurements with temporary SQLite files and mocked HTTP. */
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { LaneScheduler, AccountTelemetry } from '../src/app/index.ts'
import { boundedMarkdown } from '../src/core/index.ts'
import { OctoClient } from '../src/infra/octo/index.ts'
import { RuntimeDb } from '../src/infra/sqlite/index.ts'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const srcDir = resolve(root, 'src')
const { name, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

function walk(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    else if (entry.isFile()) out.push(full)
  }
  return out
}

const fmtMs = (ms) => `${ms.toFixed(2)}ms`
const results = []

// 1. Measure the empty scheduler only. The initial wake calibrates its counter.
{
  const dir = mkdtempSync(join(tmpdir(), 'octo-bench-idle-'))
  const store = new RuntimeDb(join(dir, 'runtime.sqlite'), 'bench_bot')
  const scheduler = new LaneScheduler(store, async () => {}, { maxConcurrentTurns: 4 })
  try {
    scheduler.wake()
    const wakeQueries = scheduler.stats.sqlQueries
    assert.ok(wakeQueries > 0, 'scheduler query counter did not observe the initial wake')
    const start = performance.now()
    await setTimeout(1000)
    const elapsed = performance.now() - start
    const idleQueries = scheduler.stats.sqlQueries - wakeQueries
    results.push(['Idle SQL (scheduler only)', `${(idleQueries * 1000 / elapsed).toFixed(2)} SQL/s`,
      `wakeQueries=${wakeQueries}, idleQueries=${idleQueries}, interval=${fmtMs(elapsed)}, timer=${scheduler.hasTimer}`])
  } finally {
    await scheduler.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

// 2. One route, one job at a time. Time through callback entry, then finish
// each job locally so that the next wake cannot redispatch the same queue head.
{
  const dir = mkdtempSync(join(tmpdir(), 'octo-bench-lat-'))
  const store = new RuntimeDb(join(dir, 'runtime.sqlite'), 'bench_bot')
  const warmup = 50
  const samples = 1000
  const latencies = []
  let enqueuedAt = 0
  let dispatchedSeq
  let failure
  const scheduler = new LaneScheduler(
    store,
    async ({ seq }) => {
      latencies.push(performance.now() - enqueuedAt)
      assert.notEqual(seq, dispatchedSeq, 'scheduler repeated the previous queue head')
      dispatchedSeq = seq
      store.markJobRunning(seq, 'bench_session')
      store.markJobReady(seq, 'pong')
      store.markJobSending(seq)
      store.markJobSent(seq, String(seq))
    },
    {
      maxConcurrentTurns: 4,
      onError: (error) => {
        failure = error
        void scheduler.stop()
      },
    },
  )
  try {
    for (let i = 0; i < warmup + samples; i++) {
      const messageId = String(800000000000000 + i)
      enqueuedAt = performance.now()
      const added = store.addJob(messageId, {
        messageId,
        messageSeq: i + 1,
        sender: 'user_1',
        text: `ping ${i}`,
        channelType: 1,
        channelId: 'user_1',
      })
      scheduler.wake()
      await setImmediate()
      if (failure) throw failure
      assert.ok(added.inserted)
      assert.equal(dispatchedSeq, added.seq)
    }
    const { sent } = store.db.prepare(
      "SELECT COUNT(DISTINCT result_id) AS sent FROM jobs WHERE state = 'sent' AND attempts = 1",
    ).get()
    assert.equal(sent, warmup + samples)
    assert.equal(scheduler.stats.completed, sent)
    assert.equal(latencies.length, sent)
    const sorted = latencies.slice(warmup).sort((a, b) => a - b)
    const percentile = (q) => fmtMs(sorted[Math.ceil(q * samples) - 1])
    results.push(['Enqueue-to-dispatch latency', `p50=${percentile(0.5)}, p95=${percentile(0.95)}`,
      `max=${percentile(1)}, samples=${samples}, warmup=${warmup}, sent=${sent} local`])
  } finally {
    await scheduler.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

// 3. Read coalescing and cache hits for members, card profile and rules.
{
  const groupId = 'f'.repeat(32)
  let httpCalls = 0
  const fetchImpl = async (url) => {
    httpCalls += 1
    const u = String(url)
    if (u.endsWith('/members')) {
      return Response.json({ members: [{ uid: 'bot_1', robot: 1, status: 1 }, { uid: 'user_1', robot: 0, status: 1 }] })
    }
    if (u.endsWith('/md')) return Response.json({ content: '# Group rules', version: 1 })
    if (u.endsWith('/card/profile')) return Response.json({ profile: 'compact' })
    throw new Error('unexpected benchmark request')
  }
  const client = new OctoClient({ apiBase: 'https://im.deepminer.com.cn/api', token: 'bf_bench_token', fetchImpl })
  const concurrent = await Promise.all([
    client.getGroupMembers(groupId),
    client.getGroupMembers(groupId),
    client.getGroupMembers(groupId),
    client.cardProfile(),
    client.cardProfile(),
    client.rules(2, groupId),
    client.rules(2, groupId),
  ])
  const initialCalls = httpCalls
  const repeated = [await client.getGroupMembers(groupId), await client.cardProfile(), await client.rules(2, groupId)]
  results.push(['Cached reads (OctoClient)', `${httpCalls} mock HTTP calls`,
    `${concurrent.length + repeated.length} reads, initial=${initialCalls}, repeated=${httpCalls - initialCalls}`])
}

// 4. SQLite WAL micro-batch write throughput (500 rows)
{
  const dir = mkdtempSync(join(tmpdir(), 'octo-bench-wal-'))
  const store = new RuntimeDb(join(dir, 'runtime.sqlite'), 'bench_bot')
  try {
    const N = 500
    const t0 = performance.now()
    for (let i = 0; i < N; i++) {
      store.markInboxSeen(`msg_${i}`, true)
    }
    store.batch.flush()
    const ms = performance.now() - t0
    assert.equal(store.db.prepare('SELECT COUNT(*) AS rows FROM inbox_seen').get().rows, N)
    results.push([`SQLite WAL inbox_seen (${N})`, fmtMs(ms), `${Math.round((N / ms) * 1000)} rows/s`])
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

// 5. Telemetry 1,000 turns + boundedMarkdown 100x
{
  const tel = new AccountTelemetry('11111111-1111-4111-8111-111111111111')
  const t0 = performance.now()
  for (let i = 0; i < 1000; i++) {
    const t = tel.beginTurn()
    t.markTtft()
    t.finish('succeeded')
  }
  const snap = tel.snapshot('online')
  const ms = performance.now() - t0
  results.push(['Telemetry (1,000 turns + snap)', fmtMs(ms), `turnsTotal=${snap.metrics.turnsTotal}`])

  const sample = '# Heading\n\n' + '这是一段用于测试分段与安全裁剪性能的示例文本。'.repeat(240)
  const t1 = performance.now()
  let chars = 0
  for (let i = 0; i < 100; i++) chars += boundedMarkdown(sample, 4000).length
  results.push(['boundedMarkdown (100x)', fmtMs(performance.now() - t1), `${chars} chars`])
}

console.log(`${name} v${version} local benchmarks (Node ${process.version})`)
for (const [label, value, note] of results) {
  console.log(`  - ${label.padEnd(32)} ${value.padStart(12)}  (${note})`)
}

console.log('\nBuilt bundle sizes (dist/):')
for (const rel of [
  'dist/contracts/index.js',
  'dist/server/index.js',
  'dist/client/entry.js',
  'dist/client/studio.js',
  'dist/client/studio.css',
]) {
  try {
    const bytes = statSync(resolve(root, rel)).size
    console.log(`  - ${rel.padEnd(28)} ${(bytes / 1024).toFixed(2).padStart(7)} KiB (${bytes} bytes)`)
  } catch {
    console.log(`  - ${rel.padEnd(28)} (not built yet)`)
  }
}

const srcFiles = walk(srcDir).filter((f) => /\.(ts|tsx|css)$/.test(f))
let totalLines = 0
let totalBytes = 0
for (const f of srcFiles) {
  totalBytes += statSync(f).size
  totalLines += readFileSync(f, 'utf8').split('\n').length
}
console.log('\nSource footprint (src/ TS/TSX/CSS):')
console.log(`  - v${version} src: ${srcFiles.length} files, ${totalLines} lines, ${(totalBytes / 1024).toFixed(1)} KiB`)
