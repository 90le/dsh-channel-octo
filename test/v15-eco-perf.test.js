import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractTarGzSingleFile } from '../src/io-utils.js'
import { installOctoCli, detectOctoCli, applyEcoToWorkspace } from '../src/eco-cli.js'
import { Store } from '../src/store.js'
import { registerWeb } from '../src/web.js'
import { createEcoView } from '../src/eco-view.js'

function makeTarGz(entries) {
  const chunks = []
  for (const { name, content } of entries) {
    const data = Buffer.from(content)
    const header = Buffer.alloc(512, 0)
    header.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8')
    header.write('0000755\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(data.byteLength.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
    header.write('00000000000\0', 136, 12, 'ascii')
    header.write('        ', 148, 8, 'ascii')
    header[156] = 48 // '0'
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
    chunks.push(header, data)
    const rem = data.byteLength % 512
    if (rem) chunks.push(Buffer.alloc(512 - rem, 0))
  }
  chunks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(chunks))
}

test('extractTarGzSingleFile extracts target binary and rejects traversal', () => {
  const good = makeTarGz([{ name: 'octo-cli_0.19.5/octo-cli.exe', content: 'FAKE-EXE-CONTENT' }])
  assert.equal(extractTarGzSingleFile(good, 'octo-cli.exe').toString('utf8'), 'FAKE-EXE-CONTENT')

  const bad = makeTarGz([{ name: '../evil/octo-cli.exe', content: 'BAD' }])
  assert.throws(() => extractTarGzSingleFile(bad, 'octo-cli.exe'), /unsafe_archive_entry/)
})

test('installOctoCli downloads official asset, verifies SHA-256, and detects managed binary', async t => {
  const root = mkdtempSync(join(tmpdir(), 'octo-eco-install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const binName = process.platform === 'win32' ? 'octo-cli.exe' : 'octo-cli'
  const osName = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux'
  const cpuName = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const assetName = `octo-cli_0.19.5_${osName}_${cpuName}.tar.gz`
  const archive = makeTarGz([{ name: binName, content: 'BINARY-DATA' }])
  const validHash = createHash('sha256').update(archive).digest('hex')
  const makeFetch = hash => async url => {
    const href = String(url)
    if (href.includes('api.github.com')) {
      return new Response(JSON.stringify({
        tag_name: 'v0.19.5',
        assets: [
          { name: assetName, browser_download_url: `https://github.com/Mininglamp-OSS/octo-cli/releases/download/v0.19.5/${assetName}` },
          { name: 'checksums.txt', browser_download_url: 'https://github.com/Mininglamp-OSS/octo-cli/releases/download/v0.19.5/checksums.txt' },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (href.endsWith('checksums.txt')) return new Response(`${hash}  ${assetName}\n`, { status: 200 })
    return new Response(archive, { status: 200 })
  }

  // Tampered checksum must fail closed.
  await assert.rejects(() => installOctoCli({ binDir: root, fetchImpl: makeFetch('0'.repeat(64)) }), /checksum_mismatch/)

  // Valid checksum installs and is detected cleanly.
  const res = await installOctoCli({
    binDir: root,
    fetchImpl: makeFetch(validHash),
    exec: () => 'octo-cli version 0.19.5\n',
  })
  assert.equal(res.ok, true)
  assert.equal(res.available, true)
  assert.equal(res.managed, true)
  assert.equal(res.version, '0.19.5')
  assert.equal(readFileSync(join(root, binName), 'utf8'), 'BINARY-DATA')
  assert.equal(detectOctoCli({ binDir: root, exec: () => '0.19.5' }).managed, true)

  // Real official `octo-cli version` multi-line JSON output parses correctly.
  const jsonProbe = detectOctoCli({
    binDir: root,
    exec: (_cmd, args) => {
      if (args[0] === 'version') {
        return JSON.stringify({ data: { version: '0.19.5', build_date: '2026-10-29T02:27:40Z' }, ok: true }, null, 2)
      }
      throw Object.assign(new Error('unexpected flag'), { status: 2 })
    },
  })
  assert.equal(jsonProbe.available, true)
  assert.equal(jsonProbe.managed, true)
  assert.equal(jsonProbe.version, '0.19.5')

  // Fails closed if post-install verification fails.
  await assert.rejects(() => installOctoCli({
    binDir: root,
    fetchImpl: makeFetch(validHash),
    exec: () => { throw new Error('broken binary') },
  }), /install_verification_failed/)
})

test('applyEcoToWorkspace idempotently appends and updates AGENTS.md without clobbering user text', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'octo-eco-ws-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(join(cwd, 'AGENTS.md'), '# My Project\nKeep this line.\n', 'utf8')
  applyEcoToWorkspace(cwd, { available: true, version: '0.19.5' })
  const first = readFileSync(join(cwd, 'AGENTS.md'), 'utf8')
  assert.match(first, /Keep this line\./)
  assert.match(first, /v0\.19\.5/)
  applyEcoToWorkspace(cwd, { available: true, version: '0.20.0' })
  const second = readFileSync(join(cwd, 'AGENTS.md'), 'utf8')
  assert.match(second, /Keep this line\./)
  assert.match(second, /v0\.20\.0/)
  assert.equal(second.match(/dsh-octo-cli:start/g).length, 1)
})

test('Store uses WAL mode and statement caching cleanly', t => {
  const root = mkdtempSync(join(tmpdir(), 'octo-wal-'))
  const store = new Store(root, 'wal-fixture')
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const mode = store.db.prepare('PRAGMA journal_mode').get()
  assert.equal(Object.values(mode)[0], 'wal')
  assert.equal(store.db.prepare('SELECT 1 AS ok'), store.db.prepare('SELECT 1 AS ok'))
})

test('web.js exposes SSE /events stream and ETag 304 conditional responses', async () => {
  let routeHandler
  const listeners = new Set()
  const accounts = {
    overviewVersion: 4,
    subscribeChanges(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    overview: () => ({ accounts: [] }),
    ecoCliStatus: () => ({ available: false, domains: [] }),
    installEcoCli: async () => ({ ok: true, available: true, version: '0.19.5' }),
    applyEcoToAccountWorkspace: async () => ({ ok: true, file: 'AGENTS.md' }),
  }
  const ctx = {
    webServer: { protocol: 'http:', register(def) { routeHandler = def.handler; return () => {} } },
    get(name) {
      if (name === 'connection') return { requestRejection: () => undefined }
      return undefined
    },
  }
  registerWeb(ctx, accounts)

  const reqBase = (method, url, headers = {}) => ({
    method, url, headers: { host: 'localhost:3080', ...headers },
    iterator: async function* () { yield Buffer.from('{}') }, resume() {}, once() {},
  })
  const makeRes = () => {
    const out = { status: 0, headers: {}, body: '', writableEnded: false, destroyed: false, closeFns: [] }
    out.writeHead = (code, h) => { out.status = code; out.headers = h }
    out.write = chunk => { out.body += chunk }
    out.end = chunk => { out.body += chunk ?? ''; out.writableEnded = true }
    out.once = (ev, fn) => { if (ev === 'close') out.closeFns.push(fn) }
    out.off = () => {}
    return out
  }

  // First GET returns 200 + ETag.
  const r1 = makeRes()
  await routeHandler(reqBase('GET', '/api/dsh-channel-octo'), r1)
  assert.equal(r1.status, 200)
  assert.ok(r1.headers.ETag)

  // Conditional GET returns 304 Not Modified.
  const r2 = makeRes()
  await routeHandler(reqBase('GET', '/api/dsh-channel-octo', { 'if-none-match': r1.headers.ETag }), r2)
  assert.equal(r2.status, 304)

  // SSE stream emits ready and live update, then cleans up listener.
  const sseRes = makeRes()
  await routeHandler(reqBase('GET', '/api/dsh-channel-octo/events'), sseRes)
  assert.equal(sseRes.status, 200)
  assert.match(sseRes.headers['Content-Type'], /text\/event-stream/)
  for (const fn of listeners) fn({ version: 5, reason: 'test' })
  assert.match(sseRes.body, /event: update/)
  for (const fn of sseRes.closeFns) fn()
  assert.equal(listeners.size, 0)

  // /eco/install requires trustedEditor.
  const deny = makeRes()
  await routeHandler(reqBase('POST', '/api/dsh-channel-octo/eco/install', { 'content-type': 'application/json' }), deny)
  assert.equal(deny.status, 403)
  const allow = makeRes()
  await routeHandler(reqBase('POST', '/api/dsh-channel-octo/eco/install', { 'content-type': 'application/json', 'x-dsh-octo-client': '1' }), allow)
  assert.equal(allow.status, 200)
  assert.equal(JSON.parse(allow.body).version, '0.19.5')
})

test('eco-view.js renders plain Chinese one-click install button when not installed', () => {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const React = { createElement: h, useState: init => [init, () => {}], useEffect: () => {}, useRef: v => ({ current: v }) }
  const View = createEcoView(React, { Button: 'button' })
  const tree = View({ request: async () => ({ available: false, domains: [] }), lang: 'zh' })
  const text = JSON.stringify(tree)
  assert.match(text, /一键从 GitHub 安装/)
  assert.doesNotMatch(text, /binary_not_found/)
  assert.doesNotMatch(text, /零密钥/)
})
