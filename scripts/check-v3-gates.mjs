import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const srcDir = resolve(root, 'src')

const ENTRYPOINTS = new Set([
  'src/v3-entry.ts',
  'src/web/entry.tsx',
  'src/web/studio.tsx',
  'src/contracts/index.ts',
])

const CORE_FORBIDDEN_NODE = new Set([
  'node:fs',
  'node:fs/promises',
  'node:http',
  'node:https',
  'node:http2',
  'node:net',
  'node:tls',
  'node:sqlite',
  'node:child_process',
])

function walkTs(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkTs(full))
    else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) out.push(full)
  }
  return out
}

function norm(file) {
  return relative(root, file).replaceAll('\\', '/')
}

function layerOf(rel) {
  if (rel.startsWith('src/contracts/')) return 'contracts'
  if (rel.startsWith('src/core/')) return 'core'
  if (rel.startsWith('src/infra/')) return 'infra'
  if (rel.startsWith('src/app/')) return 'app'
  if (rel.startsWith('src/api/')) return 'api'
  if (rel.startsWith('src/web/')) return 'web'
  return 'entry'
}

function parseImports(source) {
  const specs = []
  const re = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g
  let m
  while ((m = re.exec(source)) !== null) {
    specs.push(m[1])
  }
  return [...new Set(specs)]
}

function resolveRelative(fromFile, spec, known) {
  const base = resolve(dirname(fromFile), spec)
  for (const candidate of [base, base + '.ts', base + '.tsx', join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (known.has(candidate)) return candidate
  }
  return null
}

const files = walkTs(srcDir)
const known = new Set(files)
const graph = new Map()
const incoming = new Map(files.map(f => [f, 0]))
const layerViolations = []

for (const file of files) {
  const rel = norm(file)
  const layer = layerOf(rel)
  const source = readFileSync(file, 'utf8')
  const specs = parseImports(source)
  const edges = []

  for (const spec of specs) {
    if (spec.endsWith('.css')) continue
    if (spec.startsWith('.')) {
      const target = resolveRelative(file, spec, known)
      if (!target) continue
      edges.push(target)
      incoming.set(target, (incoming.get(target) ?? 0) + 1)
      const targetLayer = layerOf(norm(target))
      if (layer === 'contracts' && targetLayer !== 'contracts') {
        layerViolations.push(`${rel} (contracts) -> ${norm(target)} (${targetLayer})`)
      } else if (layer === 'core' && !['contracts', 'core'].includes(targetLayer)) {
        layerViolations.push(`${rel} (core) -> ${norm(target)} (${targetLayer})`)
      } else if (layer === 'web' && !['contracts', 'web'].includes(targetLayer)) {
        layerViolations.push(`${rel} (web) -> ${norm(target)} (${targetLayer})`)
      }
      continue
    }

    // External / built-in import rules
    if (layer === 'contracts') {
      layerViolations.push(`${rel} (contracts) must not import external/built-in module "${spec}"`)
    } else if (layer === 'core' && CORE_FORBIDDEN_NODE.has(spec)) {
      layerViolations.push(`${rel} (core) must not import I/O module "${spec}"`)
    } else if (layer === 'web') {
      if (spec.startsWith('node:')) {
        layerViolations.push(`${rel} (web) must not import Node built-in "${spec}"`)
      } else if (spec !== 'react' && spec !== 'react-dom' && spec !== 'react/jsx-runtime' && !spec.startsWith('@deepseek-ai/')) {
        layerViolations.push(`${rel} (web) must not import non-host module "${spec}"`)
      }
    }
  }
  graph.set(file, [...new Set(edges)])
}

// Cycle detection (DFS 3-color)
const WHITE = 0, GRAY = 1, BLACK = 2
const color = new Map()
const stack = []
const cycles = []

function dfs(node) {
  color.set(node, GRAY)
  stack.push(node)
  for (const next of graph.get(node) ?? []) {
    const st = color.get(next) ?? WHITE
    if (st === GRAY) {
      cycles.push([...stack.slice(stack.indexOf(next)), next].map(norm).join(' -> '))
    } else if (st === WHITE) {
      dfs(next)
    }
  }
  stack.pop()
  color.set(node, BLACK)
}

for (const file of files) {
  if ((color.get(file) ?? WHITE) === WHITE) dfs(file)
}

const orphans = files
  .filter(f => (incoming.get(f) ?? 0) === 0 && !ENTRYPOINTS.has(norm(f)))
  .map(norm)

let failed = false
if (cycles.length) {
  failed = true
  console.error('CYCLE VIOLATIONS:\n' + cycles.map(c => '  - ' + c).join('\n'))
}
if (layerViolations.length) {
  failed = true
  console.error('LAYER VIOLATIONS:\n' + layerViolations.map(v => '  - ' + v).join('\n'))
}
if (orphans.length) {
  failed = true
  console.error('ORPHAN MODULES:\n' + orphans.map(o => '  - ' + o).join('\n'))
}

if (failed) process.exit(1)
console.log(`check-v3-gates OK: ${files.length} TS/TSX modules, 0 cycles, 0 layer violations, 0 orphans`)
