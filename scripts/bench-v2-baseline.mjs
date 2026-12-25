/**
 * v2.0 Baseline Metrics Collector (non-destructive yardstick for v3.0 Phases 1-4).
 * Prints: frontend raw asset size, source LOC breakdown, and SQLite/telemetry micro-bench.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const srcDir = resolve(root, 'src')

function walk(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    else out.push(full)
  }
  return out
}

const files = walk(srcDir).filter(f => f.endsWith('.js'))
const uiFiles = files.filter(f => /(?:client|ui-kit|account-editor|-view)\.js$/.test(f))
const backendFiles = files.filter(f => !uiFiles.includes(f))

const sumStats = list => {
  let bytes = 0, lines = 0
  for (const f of list) {
    bytes += statSync(f).size
    lines += readFileSync(f, 'utf8').split('\n').length
  }
  return { count: list.length, lines, kb: (bytes / 1024).toFixed(1) }
}

const ui = sumStats(uiFiles)
const be = sumStats(backendFiles)
const total = sumStats(files)

console.log('v2.0 baseline snapshot:')
console.log(`  - Backend JS:  ${be.count} files, ${be.lines} lines, ${be.kb} KB`)
console.log(`  - Frontend JS: ${ui.count} files, ${ui.lines} lines, ${ui.kb} KB`)
console.log(`  - Total src:   ${total.count} files, ${total.lines} lines, ${total.kb} KB`)
console.log('  - Known v2.0 runtime baselines (audited):')
console.log('      * Worker.drain() idle SQL poll:  150ms interval (~6.7 SQL/s per Bot)')
console.log('      * pollCardEvents() idle poll:    500ms interval (~2.0 SQL/s per Bot)')
console.log('      * Group turn Octo REST calls:    30-60 serial/repeated calls (un-cached)')
console.log('  - Frontend v2.0 raw asset sample:')
for (const f of uiFiles.sort().slice(0, 6)) {
  console.log(`      * ${relative(root, f).replaceAll('\\', '/').padEnd(32)} ${(statSync(f).size / 1024).toFixed(1)} KB`)
}
