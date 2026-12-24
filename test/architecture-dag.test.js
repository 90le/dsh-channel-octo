import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '../src')

function listJsFiles(dir) {
  const results = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) results.push(...listJsFiles(full))
    else if (entry.isFile() && entry.name.endsWith('.js')) results.push(full)
  }
  return results
}

function parseStaticImports(source) {
  const specifiers = []
  // Match static import ... from '...', import '...', and export ... from '...'
  const pattern = /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g
  let match
  while ((match = pattern.exec(source)) !== null) {
    specifiers.push(match[1])
  }
  return specifiers
}

function findCycles(graph) {
  const WHITE = 0, GRAY = 1, BLACK = 2
  const color = new Map()
  const stack = []
  const cycles = []

  function dfs(node) {
    color.set(node, GRAY)
    stack.push(node)
    for (const next of graph.get(node) ?? []) {
      if (!graph.has(next)) continue
      const state = color.get(next) ?? WHITE
      if (state === GRAY) {
        const start = stack.indexOf(next)
        cycles.push([...stack.slice(start), next])
      } else if (state === WHITE) {
        dfs(next)
      }
    }
    stack.pop()
    color.set(node, BLACK)
  }

  for (const node of graph.keys()) {
    if ((color.get(node) ?? WHITE) === WHITE) dfs(node)
  }
  return cycles
}

test('src/**/*.js static import graph is a DAG with zero cycles', () => {
  const files = listJsFiles(srcDir)
  assert.ok(files.length > 0, 'expected JS files in src/')

  const graph = new Map()
  for (const file of files) {
    const source = readFileSync(file, 'utf8')
    const deps = [...new Set(parseStaticImports(source).map(spec => resolve(dirname(file), spec)))]
    graph.set(file, deps)
  }

  const cycles = findCycles(graph).map(cycle =>
    cycle.map(file => file.slice(srcDir.length + 1).replaceAll('\\', '/')).join(' -> ')
  )
  assert.deepEqual(cycles, [], `Circular static imports detected:\n${cycles.join('\n')}`)
})
