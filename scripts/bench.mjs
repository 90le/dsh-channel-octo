import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Store } from '../src/store.js'
import { AccountTelemetry } from '../src/telemetry.js'
import { boundedMarkdown } from '../src/outbound-text.js'
import { Accounts } from '../src/accounts.js'

const fmt = ms => `${ms.toFixed(2)}ms`
const rows = []

// 1. SQLite WAL batch write + read
{
  const dir = mkdtempSync(join(tmpdir(), 'octo-bench-wal-'))
  const store = new Store(dir, 'bench-bot')
  try {
    const N = 500
    const t0 = performance.now()
    store.db.exec('BEGIN')
    const ins = store.db.prepare('INSERT INTO inbox_seen (message_id) VALUES (?)')
    for (let i = 0; i < N; i++) ins.run(`msg_${i}`)
    store.db.exec('COMMIT')
    const writeMs = performance.now() - t0

    const t1 = performance.now()
    const sel = store.db.prepare('SELECT message_id FROM inbox_seen')
    const got = sel.all()
    const readMs = performance.now() - t1
    rows.push(['SQLite WAL write (500 rows)', fmt(writeMs), `${Math.round((N / writeMs) * 1000)} rows/s`])
    rows.push(['SQLite WAL read (500 rows)', fmt(readMs), `${got.length} rows`])
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

// 2. AccountTelemetry 1,000 turns + snapshot
{
  const tel = new AccountTelemetry()
  const t0 = performance.now()
  for (let i = 0; i < 1000; i++) {
    tel.turnStarted()
    tel.recordTtft(100 + (i % 400))
    tel.turnFinished('succeeded', 250 + (i % 600))
  }
  const snap = tel.snapshot()
  const ms = performance.now() - t0
  rows.push(['Telemetry (1,000 turns + snap)', fmt(ms), `avg=${snap.avgTtftMs}ms p95=${snap.p95TtftMs}ms`])
}

// 3. boundedMarkdown chunking
{
  const sample = '# Heading\n\n' + '这是一段用于测试分段与安全裁剪性能的示例文本。'.repeat(240)
  const t0 = performance.now()
  let count = 0
  for (let i = 0; i < 100; i++) {
    const out = boundedMarkdown(sample, 4000)
    count += out.length
  }
  const ms = performance.now() - t0
  rows.push(['boundedMarkdown (100×)', fmt(ms), `${count} chars processed`])
}

// 4. Accounts.ecoCliStatus() cold vs 60s cached
{
  const ctx = { logger: () => ({ info() {}, warn() {}, error() {} }), get: () => undefined }
  const accounts = new Accounts(ctx, {})
  const t0 = performance.now()
  accounts.ecoCliStatus({ refresh: true })
  const coldMs = performance.now() - t0

  const t1 = performance.now()
  for (let i = 0; i < 1000; i++) accounts.ecoCliStatus()
  const cachedMs = performance.now() - t1
  rows.push(['ecoCliStatus cold (1×)', fmt(coldMs), 'subprocess probe'])
  rows.push(['ecoCliStatus cached (1,000×)', fmt(cachedMs), `${Math.round(1_000 / Math.max(0.01, cachedMs) * 1000)} calls/s`])
}

console.log('dsh-channel-octo benchmark results:')
for (const [name, time, extra] of rows) {
  console.log(`  - ${name.padEnd(32)} ${time.padStart(10)}  (${extra})`)
}
