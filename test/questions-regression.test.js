import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTick, setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { TurnRunner } from '../src/app/turn-runner.ts'
import { QuestionBridge } from '../src/infra/dsh/questions.ts'
import { readApiError } from '../src/infra/octo/api-errors.ts'
import { createInteractiveCard, supportsInteractiveProfile } from '../src/core/cards/interactive.ts'
import { RuntimeDb } from '../src/infra/sqlite/index.ts'

const options = [{ label: 'yes' }, { label: 'no' }]
const question = { id: 'question', question: 'Proceed?', options }
const approval = { ...question, id: 'approval', intent: 'approval' }
const job = (id) => ({ sender: 'user', channel_type: 2, channel_id: id, session_id: 's-' + id })
const target = (id) => ({ sender: 'user', channelType: 2, channelId: id })

function fixture(t, overrides = {}) {
  const closed = []
  const store = new RuntimeDb(':memory:', 'bot')
  // Allow answer cleanup and aborted questions to finish before closing SQLite.
  const pending = []
  t.after(async () => {
    for (const { controller } of pending) controller.abort()
    await Promise.allSettled(pending.map((item) => item.result))
    store.close()
  })
  const frames = new Map()
  const account = { botKind: 'user', botUid: 'bot', spaceId: 'space', channelPolicy: 'joined', senderPolicy: 'octo' }
  const api = {
    cardProfile: async () => ({
      enabled: true, card_version: '1.5', profiles: ['octo/v1', 'octo/interaction-v1'],
      config: { card_enabled: true, display_enabled: true, interaction_enabled: true },
      elements: ['TextBlock'], inputs: ['Input.ChoiceSet', 'Input.Text'],
      limits: { max_nodes: 20, max_payload_bytes: 12000, max_inputs_bytes: 8000 },
    }),
    progressCard: async (_route, frame) => {
      const id = String(1000 + frames.size)
      frames.set(id, frame)
      return id
    },
    editProgress: async () => {},
    send: async () => {},
    ...overrides,
  }
  const runner = new TurnRunner({
    getAccount: () => account,
    getApiBase: () => 'https://example.invalid/api',
    getBotConfig: () => ({ ...account, allowed: new Set() }),
    api,
    telemetry: { recordWafBlock() {} },
    store,
    onCardClosed: (id) => closed.push(id),
  })
  const ask = (id, item = question, authorize = () => true) => {
    const controller = new AbortController()
    const result = runner.questions.ask([item], job(id), controller.signal, undefined, authorize)
    void result.catch(() => {})
    pending.push({ controller, result })
    return { controller, result }
  }
  const answer = (id, channel, data = {}) => runner.handleCardEvent({
    event_id: '123', event_type: 'card_action',
    event_data: {
      message_id: id, channel_type: 2, channel_id: channel, operator_uid: 'user', space_id: 'space',
      action_id: 'answer', inputs: { selection: 'q2' },
      data: { dsh_card_nonce: frames.get(id).card.actions[0].data.dsh_card_nonce }, ...data,
    },
  })
  return { runner, bridge: runner.questions, closed, ask, answer, account, store, frames }
}

// Shape returned by the deployed GET /v1/bot/card/profile. Submit is discovered
// through octo/v2, independent of the local actions in the actions list.
const deployed = {
  enabled: true, card_version: '1.5', profiles: ['octo/v1', 'octo/v2'],
  config: { card_enabled: true, display_enabled: true, interaction_enabled: true },
  actions: ['Action.OpenUrl', 'Action.ToggleVisibility', 'Action.CopyToClipboard'],
  elements: ['TextBlock'], inputs: ['Input.Text', 'Input.Toggle', 'Input.ChoiceSet', 'Input.Number', 'Input.Date', 'Input.Time'],
  limits: { max_input_text_bytes: 4096, max_inputs_bytes: 16384, max_nodes: 200, max_depth: 16, max_payload_bytes: 524288 },
}

test('deployed v2 negotiates approval, text, choice and hybrid without weakening legacy checks', () => {
  const text = { kind: 'text', id: 'note', label: 'Note' }
  const choice = { kind: 'choice', id: 'choice', label: 'Choice', options: [{ title: 'A', value: 'a' }, { title: 'B', value: 'b' }] }
  for (const inputs of [undefined, [text], [choice], [choice, text]]) {
    const form = { title: 'Test', actions: [{ id: 'submit', label: 'OK' }], inputs }
    const { payload } = createInteractiveCard(form, { serverProfile: deployed })
    assert.equal(payload.profile, 'octo/v2')
    assert.equal(supportsInteractiveProfile(deployed, payload), true)
    assert.equal(supportsInteractiveProfile({ ...deployed, profiles: ['octo/v1'] }, payload), false)
    assert.equal(supportsInteractiveProfile({ ...deployed, config: { ...deployed.config, interaction_enabled: false } }, payload), false)
    assert.equal(supportsInteractiveProfile(deployed, { ...payload, profile: 'octo/v1' }), false)
    const legacy = { ...deployed, profiles: ['octo/v1', 'octo/interaction-v1'] }
    assert.equal(createInteractiveCard(form, { serverProfile: legacy }).payload.profile, 'octo/interaction-v1')
  }
})

test('v2 approval validates a bound callback once, preserves the operator and never sends a duplicate prompt', async t => {
  let sent = 0, requests = 0
  const { ask, answer, frames, closed } = fixture(t, {
    cardProfile: async () => { requests++; return deployed }, send: async () => { sent++ },
  })
  const item = ask('a', approval)
  await nextTick()
  assert.equal(frames.get('1000')?.profile, 'octo/v2')
  assert.equal(await answer('1000', 'a', { operator_uid: 'other' }), false)
  assert.equal(await answer('1000', 'a', { data: { dsh_card_nonce: 'f'.repeat(32) } }), false)
  assert.equal(await answer('1000', 'a'), true)
  assert.deepEqual((await item.result).answers, [{ id: 'approval', selected: ['no'] }])
  assert.equal(await answer('1000', 'a'), false)
  assert.deepEqual([requests, sent, closed.length], [1, 0, 1])
})

test('v2 choice-only deployments drop unsupported free text without switching to a legacy profile', async t => {
  const { ask, answer, frames } = fixture(t, { cardProfile: async () => ({ ...deployed, inputs: ['Input.ChoiceSet'] }) })
  const item = ask('a')
  await nextTick()
  const frame = frames.get('1000')
  assert.equal(frame?.profile, 'octo/v2')
  assert.deepEqual(frame.card.body.filter(n => n.type.startsWith('Input.')).map(n => n.type), ['Input.ChoiceSet'])
  assert.equal(await answer('1000', 'a'), true)
  assert.deepEqual((await item.result).answers, [{ id: 'question', selected: ['no'] }])
})

test('independent channels answer in reverse order with sender, key, route and nonce isolation', async (t) => {
  const { bridge, runner, ask, answer, closed } = fixture(t)
  const a = ask('a')
  const b = ask('b', approval)
  await nextTick()
  const first = bridge.match(target('a'))
  const second = bridge.match(target('b'))
  assert.ok(first && second)
  assert.notEqual(first.key, second.key)
  assert.equal(bridge.card(second, first.key, 'q1'), false)
  assert.equal(await answer(second.binding.messageId, 'a'), false)
  assert.equal(await answer(second.binding.messageId, 'b', { operator_uid: 'other' }), false)
  assert.equal(await answer(second.binding.messageId, 'b', { data: { dsh_card_nonce: first.binding.cardNonce } }), false)
  assert.equal(await answer(second.binding.messageId, 'b'), true)
  assert.deepEqual((await b.result).answers, [{ id: 'approval', selected: ['no'] }])
  assert.equal(await answer(second.binding.messageId, 'b'), false)
  assert.equal(bridge.match(target('a')), first)
  assert.equal(runner.tryAnswerQuestionText({ ...target('a'), sender: 'other', text: '1' }), false)
  assert.equal(runner.tryAnswerQuestionText({ ...target('a'), text: '1' }), true)
  assert.deepEqual((await a.result).answers, [{ id: 'question', selected: ['yes'] }])
  assert.deepEqual(closed, [second.binding.messageId, first.binding.messageId])
})

test('same channel is exclusive across a whole batch including receipt I/O', async (t) => {
  const gate = Promise.withResolvers()
  const { bridge, ask } = fixture(t, { editProgress: () => gate.promise })
  const signal = AbortSignal.timeout(1000)
  const batch = bridge.ask([question, approval], job('a'), signal)
  void batch.catch(() => {})
  await nextTick()
  assert.equal(bridge.text(bridge.current, '2'), true)
  await nextTick()
  const collision = ask('a')
  try {
    await nextTick()
    assert.equal(bridge.match(target('a')), undefined)
    await assert.rejects(collision.result, /octo_question_invalid/)
  } finally {
    gate.resolve()
  }
  await nextTick()
  assert.equal(bridge.text(bridge.current, '1'), true)
  assert.deepEqual((await batch).answers.map((a) => a.selected), [['no'], ['yes']])
})

test('revoked authority cannot settle an already open approval by card or text', async (t) => {
  const { bridge, ask } = fixture(t)
  let allowed = true
  ask('a', approval, () => allowed)
  await nextTick()
  const pending = bridge.current
  allowed = false
  assert.equal(bridge.card(pending, pending.key, 'q1'), false)
  assert.equal(bridge.text(pending, '1'), false)
})

test('aborted question rejects late input even before the cleanup microtask runs', async (t) => {
  const { bridge, ask, closed } = fixture(t)
  const a = ask('a')
  await nextTick()
  const pending = bridge.current
  a.controller.abort()
  assert.equal(bridge.text(pending, '1'), false)
  await assert.rejects(a.result, { name: 'AbortError' })
  assert.deepEqual(closed, [pending.binding.messageId])
})

test('text answers respect current routing permissions and stop bypass', async (t) => {
  const { runner, ask, account } = fixture(t)
  ask('a')
  await nextTick()
  assert.equal(runner.tryAnswerQuestionText({ ...target('a'), command: 'stop', text: '/stop' }), false)
  account.senderPolicy = 'allowlist'
  assert.equal(runner.tryAnswerQuestionText({ ...target('a'), text: '1' }), false)
})

test('a normal receipt releases its card exactly once and invalidates stale callbacks', async (t) => {
  const { bridge, ask, answer, closed } = fixture(t)
  const a = ask('a')
  await nextTick()
  const id = bridge.current.binding.messageId
  assert.equal(await answer(id, 'a'), true)
  await a.result
  assert.deepEqual(closed, [id])
  assert.equal(await answer(id, 'a'), false)
})

test('invalid card becomes text-only and never accepts a stale retry', async (t) => {
  const { bridge, ask, answer, closed } = fixture(t)
  const a = ask('a')
  await nextTick()
  const id = bridge.current.binding.messageId
  assert.equal(await answer(id, 'a', { inputs: { selection: 'q999' } }), true)
  assert.equal(await answer(id, 'a'), false)
  assert.equal(bridge.text(bridge.match(target('a')), '1'), true)
  await a.result
  assert.deepEqual(closed, [id])
})

test('timeout frees its own channel and never leaves a pending match', async () => {
  const bridge = new QuestionBridge({ api: { send: async () => {} }, store: {}, timeoutMs: 10 })
  const pending = bridge.ask([question], job('a'), new AbortController().signal)
  await Promise.all([assert.rejects(pending, { name: 'TimeoutError' }), sleep(30)])
  assert.equal(bridge.match(target('a')), undefined)
  assert.equal(bridge.current, undefined)
})

test('live callbacks only belong to their waiting turn; stop and completion reject replay', async (t) => {
  const { bridge, ask, store, answer } = fixture(t)
  for (const aborted of [false, true]) {
    const item = ask('a')
    await nextTick()
    const active = bridge.current
    const id = active.binding.messageId
    assert.equal(bridge.match(target('a')), active)
    assert.equal(Boolean(store.getCardBinding(id)), false, 'no duplicate of a non-recoverable question')
    assert.equal(await answer(id, 'a', { message_id: '999999' }), false)
    if (aborted) {
      item.controller.abort()
      await assert.rejects(item.result, { name: 'AbortError' })
    } else {
      assert.ok(await answer(id, 'a'))
      assert.deepEqual((await item.result).answers[0].selected, ['no'])
    }
    assert.equal(await answer(id, 'a'), false)
    assert.equal(Boolean(store.getCardBinding(id)), false)
  }
})

test('reopening SQLite drops interrupted question callbacks and preserves unrelated bindings', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'question-restart-'))
  const path = join(cwd, 'runtime.sqlite')
  let db = new RuntimeDb(path, 'bot')
  try {
    db.saveCardBinding('1', JSON.stringify({ questionKey: 'stale' }), Date.now() + 1000)
    db.saveCardBinding('2', JSON.stringify({ type: 'other' }), Date.now() + 1000)
    db.saveCardBinding('3', 'legacy', Date.now() + 1000)
    db.close()
    db = new RuntimeDb(path, 'bot')
    assert.equal(Boolean(db.getCardBinding('1')), false)
    assert.ok(db.getCardBinding('2'))
    assert.equal(db.getCardBinding('3').binding, 'legacy')
  } finally {
    db.close()
    rmSync(cwd, { recursive: true, force: true })
  }
})

function denied() {
  return readApiError(Response.json({
    status: 403, error: { code: 'err.server.bot_api.not_group_member', http_status: 403 },
  }, { status: 403 }))
}

test('profile permission denial cannot fall back to sending a plain approval', async (t) => {
  let posts = 0
  const { ask } = fixture(t, {
    cardProfile: async () => { throw await denied() },
    send: async () => { posts++ },
  })
  const item = ask('a', approval)
  await nextTick()
  assert.equal(posts, 0)
  await assert.rejects(item.result, { status: 403 })
})

test('official denial or uncertain edit never sends a second receipt, confirmed WAF can fall back', async (t) => {
  const posts = []
  const errors = [await denied(), new Error('network'), await readApiError(new Response('<html>Blocked</html>', {
    status: 403, headers: { 'Content-Type': 'text/html' },
  }))]
  const { bridge, ask } = fixture(t, {
    editProgress: async () => { throw errors.shift() },
    send: async (channel) => { posts.push(channel) },
  })
  for (const id of ['denied', 'uncertain', 'waf']) {
    const item = ask(id)
    await nextTick()
    assert.equal(bridge.text(bridge.match(target(id)), '1'), true)
    await item.result
  }
  assert.deepEqual(posts, ['waf'])
})

test('authority lost while waiting for receipt dispatch prevents that edit and the answer', async (t) => {
  let allowed = true
  let edits = 0
  const { bridge, ask } = fixture(t, { editProgress: async () => { edits++ } })
  const item = ask('a', approval, () => allowed)
  await nextTick()
  assert.equal(bridge.text(bridge.current, '1'), true)
  allowed = false
  await assert.rejects(item.result, /octo_access_denied/)
  assert.equal(edits, 0)
})

test('an invalid answer followed by a denied edit cannot expose the question via text', async (t) => {
  let posts = 0
  const { bridge, ask, answer } = fixture(t, {
    editProgress: async () => { throw await denied() },
    send: async () => { posts++ },
  })
  ask('a')
  await nextTick()
  const id = bridge.current.binding.messageId
  await answer(id, 'a', { inputs: { selection: 'q999' } })
  assert.equal(posts, 0)
})

test('preparing an answer has no effect before commit and cannot answer a later batch', async (t) => {
  const { runner, bridge, closed, ask } = fixture(t)
  const original = ask('a')
  await nextTick()
  const input = { ...target('a'), text: '2' }
  const pending = bridge.match(input)
  const discarded = runner.prepareQuestionText(input)
  const committed = runner.prepareQuestionText(input)
  assert.equal(runner.prepareQuestionText({ ...input, command: 'stop' }), undefined)
  assert.equal(runner.prepareQuestionText({ ...input, sender: 'stranger' }), undefined)
  assert.equal(bridge.match(input), pending)
  assert.deepEqual(closed, [])
  committed()
  assert.deepEqual((await original.result).answers[0].selected, ['no'])
  const next = ask('a', approval)
  await nextTick()
  discarded()
  committed()
  assert.equal(bridge.match(input).question.id, 'approval')
  next.controller.abort()
})

test('a prepared answer runs at most once even if authorization changes during commit', async (t) => {
  const { runner, bridge, account, ask } = fixture(t)
  ask('a')
  await nextTick()
  const input = { ...target('a'), text: '1' }
  const afterCommit = runner.prepareQuestionText(input)
  account.senderPolicy = 'allowlist'
  afterCommit()
  account.senderPolicy = 'octo'
  afterCommit()
  assert.ok(bridge.match(input))
})
