import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  CARD_VERSION,
  DISPLAY_PROFILE,
  INTERACTIVE_PROFILE,
  utf8Bytes,
  isPlainRecord,
  escapeCardMarkdown,
  escapeCardReviewText,
} from '../src/card-schema.js'
import { registerWeb } from '../src/web.js'

test('card-schema.js leaf exports match expected invariants', () => {
  assert.equal(CARD_VERSION, '1.5')
  assert.equal(DISPLAY_PROFILE, 'octo/v1')
  assert.equal(INTERACTIVE_PROFILE, 'octo/v2')
  assert.equal(utf8Bytes('你好'), 6)
  assert.equal(isPlainRecord({}), true)
  assert.equal(isPlainRecord(Object.create(null)), true)
  assert.equal(isPlainRecord([]), false)
  assert.equal(isPlainRecord(null), false)
  assert.equal(escapeCardMarkdown('[a]<b\\>'), '\\[a\\]\\<b\\\\\\>')
  assert.equal(escapeCardReviewText('`x`'), '\\`x\\`')
})

test('web.js declarative guardedGets enforce auth, CSRF, no-store, and error mapping', async () => {
  let handler
  const ctx = {
    webServer: { register(spec) { handler = spec.handler; return () => {} } },
    get: name => name === 'connection' ? { requestRejection: () => undefined } : undefined,
  }
  registerWeb(ctx, {
    overview: () => ({}),
    telemetry: async () => { throw new Error('account_not_found') },
    listOverrides: async () => { throw Object.assign(new Error('disk'), { code: 'EACCES' }) },
  })
  const call = async (url, headers = {}) => {
    let status = 0
    let resHeaders = {}
    let body = ''
    await handler(
      { method: 'GET', url, headers, iterator: async function* () {}, resume() {} },
      { writeHead(code, h) { status = code; resHeaders = h }, end(chunk = '') { body += chunk } },
    )
    return { status, headers: resHeaders, data: JSON.parse(body) }
  }
  const t = { 'x-dsh-octo-client': '1' }
  const r404 = await call('/api/dsh-channel-octo/accounts/legacy/telemetry', t)
  assert.equal(r404.status, 404)
  assert.equal(r404.headers['Cache-Control'], 'no-store')
  assert.equal(r404.data.error, 'account_not_found')

  const r500 = await call('/api/dsh-channel-octo/accounts/legacy/overrides', t)
  assert.equal(r500.status, 500)
  assert.equal(r500.data.error, 'settings_not_saved')

  const r403 = await call('/api/dsh-channel-octo/accounts/legacy/telemetry')
  assert.equal(r403.status, 403)
})

test('scripts/bench.mjs runs cleanly and outputs metrics', () => {
  const script = fileURLToPath(new URL('../scripts/bench.mjs', import.meta.url))
  const out = execFileSync(process.execPath, [script], { encoding: 'utf8', timeout: 15_000 })
  assert.match(out, /SQLite WAL write/)
  assert.match(out, /Telemetry/)
  assert.match(out, /boundedMarkdown/)
  assert.match(out, /ecoCliStatus cached/)
})
