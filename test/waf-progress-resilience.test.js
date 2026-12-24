import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { isWafBlocked, readApiError, officialApiErrorCode, OctoError } from '../src/api-errors.js'
import { Progress } from '../src/progress.js'
import { safeParamSummary } from '../src/progress-events.js'

const signal = new AbortController().signal
const job = { message_id: '123', sender: 'member', channel_id: 'thread', channel_type: 5 }
const compactProfile = {
  enabled: 1,
  card_version: '1.5',
  profiles: ['octo/v1'],
  elements: ['TextBlock', 'Container', 'ColumnSet', 'Image'],
  actions: ['Action.ToggleVisibility'],
  config: { card_enabled: true, display_enabled: true },
}

function clock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  return async ms => {
    t.mock.timers.tick(ms)
    await setImmediate()
  }
}

function fixture({ profile = () => compactProfile, create = () => '456', edit = () => {} } = {}) {
  const calls = []
  const logs = []
  const api = {
    cardProfile() { calls.push({ type: 'profile' }); return profile() },
    progressCard(route, frame) { calls.push({ type: 'create', route, frame }); return create(frame) },
    editProgress(route, id, frame, seq, transient) {
      calls.push({ type: 'edit', route, id, frame, seq, transient })
      return edit(frame)
    },
    typing(route) { calls.push({ type: 'typing', route }) },
  }
  return { calls, logs, progress: new Progress(api, log => logs.push(log)) }
}

const isCompactFrame = frame => frame?.card?.body?.[0]?.type === 'Container'
const isDisplayFrame = frame => Array.isArray(frame?.card?.body) && frame.card.body.every(el => el.type === 'TextBlock')

test('isWafBlocked distinguishes HTML/non-official 403 from official JSON business 403', async () => {
  const html403 = await readApiError(
    new Response('<html><body>403 Forbidden by WAF</body></html>', {
      status: 403,
      headers: { 'content-type': 'text/html' },
    }),
    signal,
  )
  assert.equal(officialApiErrorCode(html403), undefined)
  assert.equal(isWafBlocked(html403), true)

  const empty403 = await readApiError(new Response('', { status: 403 }), signal)
  assert.equal(isWafBlocked(empty403), true)

  const unknownJson403 = await readApiError(
    Response.json({ status: 403, error: { code: 'err.custom.waf', http_status: 403 } }, { status: 403 }),
    signal,
  )
  assert.equal(isWafBlocked(unknownJson403), true)

  const officialBot403 = await readApiError(
    Response.json(
      { status: 403, error: { code: 'err.server.bot_api.not_group_member', http_status: 403 } },
      { status: 403 },
    ),
    signal,
  )
  assert.equal(officialApiErrorCode(officialBot403), 'err.server.bot_api.not_group_member')
  assert.equal(isWafBlocked(officialBot403), false)

  // Tampering with public fields cannot turn an official 403 into a WAF 403.
  officialBot403.officialCode = undefined
  officialBot403.status = 403
  assert.equal(isWafBlocked(officialBot403), false)

  const officialShared403 = await readApiError(
    Response.json(
      { status: 403, error: { code: 'err.shared.auth.forbidden', http_status: 403 } },
      { status: 403 },
    ),
    signal,
  )
  assert.equal(isWafBlocked(officialShared403), false)

  // Non-403 statuses and non-OctoError values are never WAF-blocked.
  for (const status of [400, 401, 404, 429, 500, 503]) {
    const err = await readApiError(new Response('<html>err</html>', { status }), signal)
    assert.equal(isWafBlocked(err), false)
    err.status = 403
    assert.equal(isWafBlocked(err), false, 'tampered branded non-403 must remain false')
  }
  assert.equal(isWafBlocked(new OctoError('http_403', 403)), true)
  assert.equal(isWafBlocked(new OctoError('http_400', 400)), false)
  assert.equal(isWafBlocked({ status: 403 }), false)
  assert.equal(isWafBlocked(new Error('403 Forbidden')), false)
  assert.equal(isWafBlocked(null), false)
  assert.equal(isWafBlocked(undefined), false)
})

test('WAF 403 on card create falls back compact -> display -> typing without looping', async t => {
  const tick = clock(t)
  const wafErr = await readApiError(new Response('<html>WAF blocked</html>', { status: 403 }), signal)
  const f = fixture({
    create() {
      throw wafErr
    },
  })
  const handle = f.progress.start(job, 'auto', new AbortController().signal)
  await tick(450)
  await tick(1)
  await tick(4000)
  await handle.finish('completed')

  const creates = f.calls.filter(c => c.type === 'create')
  assert.equal(creates.length, 2, 'tries compact then display once each')
  assert.equal(isCompactFrame(creates[0].frame), true)
  assert.equal(isDisplayFrame(creates[1].frame), true)
  assert.ok(f.calls.some(c => c.type === 'typing'), 'falls back to typing after display WAF 403')
  assert.deepEqual(f.logs, ['progress_waf_403', 'progress_waf_403'])
  assert.ok(f.logs.every(entry => !entry.includes('permission') && !entry.includes('403_denied')))
})

test('WAF 403 on card edit falls back compact -> display -> typing without looping', async t => {
  const tick = clock(t)
  const wafErr = await readApiError(new Response('<html>WAF blocked</html>', { status: 403 }), signal)
  const f = fixture({
    edit() {
      throw wafErr
    },
  })
  const handle = f.progress.start(job, 'auto', new AbortController().signal)
  await tick(450)
  handle.stage('running')
  await tick(800)
  await tick(1)
  await tick(4000)
  await handle.finish('completed')

  const edits = f.calls.filter(c => c.type === 'edit')
  assert.equal(edits.length, 2, 'tries compact edit then display edit once each')
  assert.equal(isCompactFrame(edits[0].frame), true)
  assert.equal(isDisplayFrame(edits[1].frame), true)
  assert.ok(f.calls.some(c => c.type === 'typing'), 'falls back to typing after display edit WAF 403')
  assert.deepEqual(f.logs, ['progress_waf_403', 'progress_waf_403'])
})

test('official JSON 403 on card create does NOT retry as display', async t => {
  const tick = clock(t)
  const official403 = await readApiError(
    Response.json(
      { status: 403, error: { code: 'err.server.bot_api.not_group_member', http_status: 403 } },
      { status: 403 },
    ),
    signal,
  )
  const f = fixture({
    create() {
      throw official403
    },
  })
  const handle = f.progress.start(job, 'auto', new AbortController().signal)
  await tick(450)
  await tick(4000)
  await handle.finish('error')

  const creates = f.calls.filter(c => c.type === 'create')
  assert.equal(creates.length, 1, 'official business 403 must not retry as display')
  assert.deepEqual(f.logs, ['progress_http_403'])
})

test('official JSON 403 on card edit stops editing without falling back to display or typing', async t => {
  const tick = clock(t)
  const official403 = await readApiError(
    Response.json(
      { status: 403, error: { code: 'err.server.bot_api.message_edit_forbidden', http_status: 403 } },
      { status: 403 },
    ),
    signal,
  )
  const f = fixture({
    edit() {
      throw official403
    },
  })
  const handle = f.progress.start(job, 'auto', new AbortController().signal)
  await tick(450)
  handle.stage('running')
  await tick(800)
  await tick(10_000)

  assert.equal(f.calls.filter(c => c.type === 'edit').length, 1)
  assert.equal(f.calls.filter(c => c.type === 'typing').length, 0)
  assert.deepEqual(f.logs, ['progress_http_403'])
})

test('missing 0.23/0.24 tool labels are localized', async t => {
  const expected = [
    ['octo_messages_send_richtext', '发送图文消息'],
    ['octo_group_mention_preference', '更新群提及偏好'],
    ['octo_groups_info_joined', '读取已加入群信息'],
    ['octo_groups_members_joined', '查询已加入群成员'],
    ['octo_registry_cards_discover', '查询注册卡片'],
    ['octo_registry_card_send', '发送注册卡片'],
    ['octo_registry_card_edit', '编辑注册卡片'],
    ['octo_obo_send', '代用户发送消息'],
  ]
  const tick = clock(t)
  for (const [name, label] of expected) {
    const f = fixture()
    const handle = f.progress.start(job, 'auto', new AbortController().signal)
    handle.trace({ kind: 'tool-start', id: 'call-' + name, name })
    await tick(450)
    const serialized = JSON.stringify(f.calls.at(-1).frame)
    assert.ok(serialized.includes(label), `expected ${name} to render label "${label}"`)
    await handle.finish('completed')
  }
})

test('safeParamSummary extracts only relative filename, result count, and HTTP status', () => {
  const summary = safeParamSummary({
    file_path: 'src/progress.js',
    statusCode: 200,
    count: 5,
    results: [1, 2, 3],
    command: 'curl -H "Authorization: Bearer SECRET_TOKEN" https://secret.invalid',
    content: 'PRIVATE_FILE_CONTENT',
    token: 'bf_NEVER_LEAK',
    secret: 'SUPER_SECRET',
  })
  assert.match(summary, /文件：src\/progress\.js/)
  assert.match(summary, /HTTP 200/)
  assert.match(summary, /返回数量：5/)
  assert.match(summary, /返回数量：3/)
  assert.doesNotMatch(summary, /curl|SECRET|PRIVATE|bf_|SUPER_SECRET|secret\.invalid/)

  // Absolute paths strip directory prefix.
  const absSummary = safeParamSummary({ path: 'C:\\Users\\admin\\repo\\app.js' })
  assert.equal(absSummary, '文件：app.js')
  assert.doesNotMatch(absSummary, /Users|admin/)

  // Sensitive filenames and traversal paths are suppressed.
  assert.equal(safeParamSummary({ file_path: '.env.production' }), '')
  assert.equal(safeParamSummary({ file_path: '../../etc/passwd' }), '')
  assert.equal(safeParamSummary({ file_path: '/home/user/.ssh/id_rsa' }), '')
  assert.equal(safeParamSummary({ filename: 'credentials.json' }), '')
})

test('frame fingerprint deduplication skips identical edits within the same second', async t => {
  const tick = clock(t)
  const f = fixture()
  const handle = f.progress.start(job, 'auto', new AbortController().signal)
  await tick(450)
  // Trigger a note that sanitizes to empty / no-op won't bump, so trigger question-open + question-closed
  // inside the same second (elapsed stays "0 秒").
  handle.trace({ kind: 'question-open' })
  handle.trace({ kind: 'question-closed' })
  await tick(500)
  // Frame is identical to the initial created frame (queued, 0 秒, no waiting).
  assert.equal(f.calls.filter(c => c.type === 'edit').length, 0, 'identical frame edit must be skipped')

  // After 5 seconds, elapsed changes from 0 秒 -> 5 秒 so refresh edit proceeds.
  await tick(5000)
  assert.equal(f.calls.filter(c => c.type === 'edit').length, 1, 'refresh edit proceeds when elapsed changes')
  await handle.finish('completed')
})
