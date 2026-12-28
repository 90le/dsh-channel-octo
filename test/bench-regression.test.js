import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { before, mock, test } from 'node:test'

import { LaneScheduler } from '../src/app/index.ts'
import { RuntimeDb } from '../src/infra/sqlite/index.ts'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const lines = []
let idleQueries
let jobs

before(async () => {
  // Check the persisted outcomes independently of the benchmark's printed claims.
  const close = RuntimeDb.prototype.close
  const stop = LaneScheduler.prototype.stop
  mock.method(RuntimeDb.prototype, 'close', function () {
    const rows = this.db.prepare('SELECT seq, state, attempts, result_id FROM jobs ORDER BY seq').all()
    if (rows.length) jobs = rows
    return close.call(this)
  })
  mock.method(LaneScheduler.prototype, 'stop', function (...args) {
    if (this.stats.dispatched === 0) idleQueries = this.stats.sqlQueries
    return stop.apply(this, args)
  })
  mock.method(console, 'log', (line) => lines.push(line))
  try {
    await import('../scripts/bench-v3.mjs')
  } finally {
    mock.restoreAll()
  }
})

test('idle benchmark calibrates the scheduler counter before measuring its delta', () => {
  assert.ok(idleQueries > 0)
  const idle = lines.find((line) => line.includes('Idle SQL')) ?? ''
  assert.ok(idle.includes(`wakeQueries=${idleQueries}`), idle)
  assert.match(idle, /idleQueries=0\b/)
  assert.match(idle, /timer=false/)
})

test('dispatch benchmark finishes distinct jobs and reports observed latencies', () => {
  assert.ok(jobs?.length)
  const sent = jobs.filter((row) => row.state === 'sent' && row.attempts === 1 && row.result_id)
  assert.equal(sent.length, jobs.length)
  assert.equal(new Set(sent.map((row) => row.result_id)).size, jobs.length)
  const latency = lines.find((line) => line.includes('Enqueue-to-dispatch')) ?? ''
  assert.match(latency, /p50=[\d.]+ms.*p95=[\d.]+ms/)
  const [, samples, warmup] = latency.match(/samples=(\d+), warmup=(\d+)/) ?? []
  assert.equal(Number(samples) + Number(warmup), jobs.length)
  assert.ok(latency.includes(`sent=${jobs.length}`), latency)
})

test('benchmark labels the installed version, mocked reads and inbox-only writes', () => {
  assert.ok(lines[0].includes(`${manifest.name} v${manifest.version}`), lines[0])
  assert.match(lines.join('\n'), /Cached reads.*3 mock HTTP calls.*10 reads, initial=3, repeated=0/)
  assert.match(lines.join('\n'), /inbox_seen.*500/)
  assert.doesNotMatch(lines.join('\n'), /Group turn REST|v2 baseline/)
})
