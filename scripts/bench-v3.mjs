/**
 * dsh-channel-octo v3.0 vs v2.0 Benchmark Suite.
 *
 * Captured v2.0 reference baselines (prior to legacy v2 removal):
 *   - Backend JS:          82 files, 17,225 lines, 897.3 KB
 *   - Frontend JS:         15 files,  4,631 lines, 303.4 KB
 *   - Total src JS:        97 files, 21,856 lines, 1,200.7 KB
 *   - Idle SQL queries/s:  ~6.7 SQL/s per bot (150ms Worker.drain poll + 500ms card poll = ~8.7 SQL/s)
 *   - Enqueue-to-dispatch: 0-150ms (polling interval)
 *   - Group turn REST:     30-60 serial/repeated calls (un-cached)
 *   - SQLite WAL 500-row:  0.77ms (646,998 rows/s)
 *   - Telemetry 1k turns:  3.10ms
 *   - boundedMarkdown 100: 58.03ms
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

import { LaneScheduler, AccountTelemetry } from '../src/app/index.ts'
import { boundedMarkdown } from '../src/core/index.ts'
import { OctoClient } from '../src/infra/octo/index.ts'
import { RuntimeDb } from '../src/infra/sqlite/index.ts'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const srcDir = resolve(root, 'src')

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

// 1. Idle SQL queries/sec (LaneScheduler idle for 300ms vs v2's ~6.7 SQL/s/bot)
{
  const dir = mkdtempSync(join(tmpdir(), 'octo-bench-idle-'))
  const store = new RuntimeDb(join(dir, 'runtime.sqlite'), 'bench_bot')
  let sqlCalls = 0
  const wrapped = Object.create(store)
  for (const method of ['queuedCount', 'queuedRoutes', 'claimNextJob', 'nextRetryAt']) {
    if (typeof store[method] === 'function') {
      wrapped[method] = (...args) => {
        sqlCalls += 1
        return store[method](...args)
      }
    }
  }
  const scheduler = new LaneScheduler(wrapped, async () => {}, { maxConcurrentTurns: 4 })
  try {
    scheduler.wake()
    await new Promise((r) => setTimeout(r, 20))
    sqlCalls = 0
    await new Promise((r) => setTimeout(r, 300))
    const idleSqlPerSec = sqlCalls / 0.3
    results.push(['Idle SQL queries/sec', `${idleSqlPerSec.toFixed(1)} SQL/s`, 'v2 baseline: ~6.7 SQL/s/bot (+2.0 card poll)'])
  } finally {
    await scheduler.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

// 2. Enqueue-to-dispatch latency (<1ms vs v2's 0-150ms)
{
  const dir = mkdtempSync(join(tmpdir(), 'octo-bench-lat-'))
  const store = new RuntimeDb(join(dir, 'runtime.sqlite'), 'bench_bot')
  const latencies = []
  let resolveDone
  let enqueuedAt = 0
  const scheduler = new LaneScheduler(
    store,
    async () => {
      latencies.push(performance.now() - enqueuedAt)
      resolveDone()
    },
    { maxConcurrentTurns: 4 },
  )
  try {
    for (let i = 0; i < 20; i++) {
      const done = new Promise((r) => { resolveDone = r })
      enqueuedAt = performance.now()
      store.addJob(`800000000000${String(i).padStart(3, '0')}`, {
        messageId: `800000000000${String(i).padStart(3, '0')}`,
        sender: 'user_1',
        text: `ping ${i}`,
        channelType: 1,
        channelId: 'user_1',
      })
      scheduler.wake()
      await done
    }
    const avgLat = latencies.reduce((a, b) => a + b, 0) / latencies.length
    results.push(['Enqueue-to-dispatch latency', fmtMs(avgLat), `max=${fmtMs(Math.max(...latencies))}; v2: 0-150ms`])
  } finally {
    await scheduler.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

// 3. Single group-turn Octo REST HTTP calls (Singleflight + tiered cache + parallelization vs v2's 30-60)
{
  const groupId = 'f'.repeat(32)
  let httpCalls = 0
  const fetchImpl = async (url) => {
    httpCalls += 1
    const u = String(url)
    if (u.endsWith('/members')) {
      return new Response(JSON.stringify({ members: [{ uid: 'bot_1', robot: 1, status: 1 }, { uid: 'user_1', robot: 0, status: 1 }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.endsWith(`/${groupId}`)) {
      return new Response(JSON.stringify({ group_no: groupId, name: 'Bench Group', status: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.includes('/md')) {
      return new Response(JSON.stringify({ content: '# Group rules', version: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (u.endsWith('/card/profile')) {
      return new Response(JSON.stringify({ profile: 'compact' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ status: 200, message_id: '1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const client = new OctoClient({ apiBase: 'https://im.deepminer.com.cn/api', token: 'bf_bench_token', fetchImpl })
  // Simulate concurrent & repeated reads within a single group turn
  await Promise.all([
    client.getGroupMembers(groupId),
    client.getGroupMembers(groupId),
    client.getGroupMembers(groupId),
    client.cardProfile(),
    client.cardProfile(),
    client.rules(2, groupId),
    client.rules(2, groupId),
  ])
  await client.getGroupMembers(groupId)
  await client.cardProfile()
  await client.rules(2, groupId)
  results.push(['Group turn REST calls (cached)', `${httpCalls} calls`, 'v2 baseline: 30-60 serial/repeated calls'])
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
    results.push(['SQLite WAL batch write (500)', fmtMs(ms), `${Math.round((N / Math.max(0.01, ms)) * 1000)} rows/s; v2: 0.77ms (raw tx)`])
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
  results.push(['Telemetry (1,000 turns + snap)', fmtMs(ms), `turnsTotal=${snap.metrics.turnsTotal}; v2: 3.10ms`])

  const sample = '# Heading\n\n' + '这是一段用于测试分段与安全裁剪性能的示例文本。'.repeat(240)
  const t1 = performance.now()
  let chars = 0
  for (let i = 0; i < 100; i++) chars += boundedMarkdown(sample, 4000).length
  results.push(['boundedMarkdown (100x)', fmtMs(performance.now() - t1), `${chars} chars; v2: 58.03ms`])
}

console.log('dsh-channel-octo v3.0 vs v2.0 benchmark:')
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
    console.log(`  - ${rel.padEnd(28)} ${(bytes / 1024).toFixed(2).padStart(7)} KB (${bytes} bytes)`)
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
console.log('\nSource footprint (src/ TS/TSX/CSS vs v2.0 JS):')
console.log(`  - v3.0 src: ${srcFiles.length} files, ${totalLines} lines, ${(totalBytes / 1024).toFixed(1)} KB`)
console.log('  - v2.0 src: 97 files, 21856 lines, 1200.7 KB (Backend 82 / 897.3 KB, Frontend 15 / 303.4 KB)')
