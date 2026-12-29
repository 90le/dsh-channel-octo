import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { buildSync } from 'esbuild'
import { BotSupervisor } from '../src/app/index.ts'
import { WukongConnection } from '../src/infra/octo/index.ts'
import { makeTranslator } from '../src/web/i18n/index.ts'

// The host supplies React. Exercise the actual wizard callbacks without a DOM or a second React install.
const bundle = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/web/components/AccountModal.tsx', import.meta.url))],
  bundle: true, write: false, jsx: 'automatic', format: 'cjs', external: ['react', 'react/jsx-runtime'],
}).outputFiles[0].text

function wizard(api, account = null, lang = 'zh', kind = 'user') {
  const state = []
  let cursor = 0
  const jsx = (type, props) => ({ type, ...props })
  const hooks = {
    jsx, jsxs: jsx,
    useState(value) {
      const key = cursor++
      if (!(key in state)) state[key] = value
      return [state[key], next => { state[key] = next }]
    },
    useMemo: fn => fn(), useRef: current => ({ current }), useCallback: fn => fn, useEffect() {},
  }
  const module = {}
  runInNewContext(bundle, { module, require: () => hooks, TextEncoder, AbortController })
  function render() {
    cursor = 0
    return module.exports.AccountModal({
      open: true, t: makeTranslator(lang), account, api, revision: 'revision', onSaved() {}, onClose() {},
    })
  }
  function nodes(node) {
    if (Array.isArray(node)) return node.flatMap(nodes)
    return node && typeof node === 'object' ? [node, ...nodes(node.children)] : []
  }
  const input = id => nodes(render()).find(el => el.id === 'dsho-acc-' + id)
  const type = (id, value) => input(id).onChange({ target: { value } })
  const step = n => nodes(render()).filter(el => el.role === 'tab')[n - 1].onClick()
  if (!account) type('token', (kind === 'app' ? 'app_' : 'bf_') + 'x'.repeat(32))
  step(2)
  type('cwd', tmpdir())
  type('sender', 'allowlist')
  type('uids', 'owner')
  step(3)
  const paused = () => input('create-paused')
  const submit = () => nodes(render().footer).find(el => el.variant === 'primary').onClick()
  const pauseLabel = () => nodes(render()).find(el =>
    el.type === 'label' && nodes(el.children).some(child => child.id === 'dsho-acc-create-paused'),
  )?.children.at(-1)
  const commands = () => nodes(render()).find(el => el.htmlFor === 'dsho-acc-dmcmd')
  return { paused, submit, step, pauseLabel, commands }
}

test('private command field explains off and safe modes and saves only the selected value', async () => {
  for (const lang of ['zh', 'en']) {
    const saved = []
    const ui = wizard({ createAccount: async input => saved.push(input.account.dmCommands) }, null, lang)
    ui.step(3)
    const field = ui.commands()
    assert.match(field.hint, /\/new/)
    field.children.onChange({ target: { value: 'off' } })
    assert.match(ui.commands().hint, lang === 'zh' ? /不生效/ : /disabled/i)
    await ui.submit()
    assert.deepEqual(saved, ['off'])
  }
})

test('create wizard defaults to immediate start and edit never changes enabled state', async () => {
  const saved = []
  const api = {
    createAccount: async input => saved.push(input.account.enabled),
    updateAccount: async (_id, input) => saved.push(Object.hasOwn(input.account, 'enabled')),
  }
  await wizard(api).submit()
  const edit = wizard(api, { id: 'id', label: 'existing' }, 'en')
  assert.equal(edit.paused(), undefined)
  await edit.submit()
  assert.deepEqual(saved, [true, false])
})

test('pause choice is visible in both locales and survives wizard navigation', async () => {
  for (const lang of ['zh', 'en']) {
    const saved = []
    const ui = wizard({ createAccount: async input => saved.push(input.account.enabled) }, null, lang)
    assert.equal(ui.paused()?.checked, false)
    assert.match(ui.pauseLabel(), lang === 'zh' ? /先保存为停用/ : /Save as paused/)
    ui.paused().onChange({ target: { checked: true } })
    ui.step(2)
    ui.step(3)
    assert.equal(ui.paused().checked, true)
    await ui.submit()
    assert.deepEqual(saved, [false])
  }
})

async function stageAccount(t, kind) {
  const dir = mkdtempSync(join(tmpdir(), 'octo-onboarding-'))
  const vault = new Map()
  const connects = t.mock.method(WukongConnection.prototype, 'connect', async () => {})
  const received = []
  let checks = 0, registrations = 0
  const message = (id, uid, type) => ({
    event_id: String(id), message: {
      message_id: String(id + 100), message_seq: id, channel_type: type, from_uid: uid,
      channel_id: type === 1 ? uid : 'a'.repeat(32),
      payload: { type: 1, content: '/help', mention: { uids: ['bot_1'] } },
    },
  })
  const supervisor = new BotSupervisor({
    dataDir: dir, ctx: { get: () => undefined }, createDshHost: () => ({}),
    credentials: { set: async (k, v) => vault.set(k, v), resolve: async k => vault.get(k) },
    fetchImpl: async (url, init) => {
      if (url.endsWith('/verify-bot')) {
        checks++
        return Response.json({ bot_uid: 'bot_1', owner_uid: 'owner', space_id: 'space_1' })
      }
      if (url.endsWith('/register')) {
        registrations++
        return Response.json({
          robot_id: kind === 'app' ? 'app_test_bot' : 'bot_1', owner_uid: 'owner',
          im_token: 'mock', ws_url: 'wss://example.invalid',
        })
      }
      if (url.endsWith('/events')) return Response.json({
        status: 1, results: [message(1, 'owner', 1), message(2, 'other', 1), message(3, 'owner', 2)],
      })
      if (url.endsWith('/sendMessage')) {
        received.push(JSON.parse(init.body).channel_id)
        return Response.json({ message_id: '987' })
      }
      return Response.json({ status: 200 })
    },
  })
  t.after(async () => { await supervisor.stop(); rmSync(dir, { recursive: true, force: true }) })
  await supervisor.start()
  const ui = wizard({ createAccount: input => supervisor.save(undefined, JSON.parse(JSON.stringify(input))) }, null, 'zh', kind)
  ui.paused()?.onChange({ target: { checked: true } })
  await ui.submit()
  await tick()
  const [bot] = supervisor.overview().accounts
  const counts = () => [checks, registrations, connects.mock.callCount()]
  assert.deepEqual([bot.enabled, ...counts()], kind === 'app' ? [false, 0, 1, 0] : [false, 1, 0, 0])
  assert.equal(supervisor.getRuntime(bot.id), null)
  return { supervisor, bot, counts, received }
}

test('paused App Bot validates through register without opening a socket', async t => {
  const { supervisor, bot, counts } = await stageAccount(t, 'app')
  await supervisor.setEnabled(bot.id, { enabled: true, revision: bot.revision })
  await tick()
  assert.deepEqual(counts(), [0, 2, 1])
})

test('paused User Bot verifies once, then the first connection uses saved policies', async t => {
  const { supervisor, bot, counts, received } = await stageAccount(t, 'user')
  const configured = await supervisor.saveRules(bot.id, {
    revision: bot.revision, settings: { channelPolicy: 'allowlist', allowedGroupIds: [], allowedThreadIds: [] },
  })
  assert.deepEqual(counts(), [1, 0, 0])
  await supervisor.setEnabled(bot.id, { enabled: true, revision: configured.revision })
  await tick()
  assert.deepEqual(counts(), [2, 1, 1])
  const rt = supervisor.getRuntime(bot.id)
  rt.recovery.requestRecoveryPass()
  const { ingestedEvents } = await rt.recovery.pollOnce()
  await tick()
  assert.equal(ingestedEvents, 1)
  assert.deepEqual(received, ['owner'])
})
