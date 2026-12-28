import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSync } from 'esbuild'
import { runInNewContext } from 'node:vm'
import { makeTranslator } from '../src/web/i18n/index.ts'

const t = makeTranslator('zh')
function host(entry, input) {
  const source = buildSync({
    entryPoints: [`src/web/${entry}.tsx`],
    jsx: 'automatic',
    bundle: true,
    write: false,
    format: 'cjs',
    external: ['react', 'react/jsx-runtime', '../store/hooks.ts'],
  }).outputFiles[0].text
  const state = []
  let index = 0
  const jsx = (type, props) => ({ type, ...props })
  const hooks = {
    jsx,
    jsxs: jsx,
    useMemo: (fn) => fn(),
    useEffect() {},
    useState(init) {
      const slot = index++
      if (!(slot in state)) state[slot] = typeof init === 'function' ? init() : init
      return [
        state[slot],
        (value) => {
          state[slot] = typeof value === 'function' ? value(state[slot]) : value
        },
      ]
    },
    useMutation: (fn) => ({ mutate: fn }),
    useQuery: () => ({ data: input }),
  }
  const module = {}
  runInNewContext(source, { module, require: () => hooks })
  const walk = (node) =>
    Array.isArray(node)
      ? node.flatMap(walk)
      : node && typeof node === 'object'
        ? [node, ...walk(node.children)]
        : []
  return (name, props) => {
    index = 0
    return walk(module.exports[name]({ t, ...props }))
  }
}

test('settings directory keeps six sections and hides group overrides on App Bot', () => {
  const render = host('components/RobotPanels')
  for (const kind of ['user', 'app']) {
    const pages = render('Directory', { account: { botKind: kind } })
      .map((x) => x['data-section'])
      .filter(Boolean)
    assert.deepEqual(pages, [
      'identity',
      'modelsTitle',
      'people',
      'behavior',
      ...(kind === 'app' ? [] : ['channels']),
      'filesTitle',
    ])
  }
})

test('test push requires an explicit live target, confirmation and no fallback on removal', async () => {
  const data = {
    routes: ['a', 'b'].map((channel_id) => ({
      channel_type: 1,
      channel_id,
      enabled: true,
      rateLimit: { max: 5, windowMs: 60000 },
    })),
  }
  const render = host('views/ProactiveView', data)
  const sent = []
  const api = {
    sendProactivePush: async (id, req) => {
      sent.push([id, req.channel_id])
      return { ok: true }
    },
  }
  const ui = () =>
    render('ProactiveView', { api, canManage: true, account: { id: 'test', label: 'test', enabled: true } })
  const send = () => ui().find((x) => x.children === t('proactiveTestSend'))
  const confirm = () => ui().find((x) => x.children === t('confirm'))
  const pick = (value) =>
    ui()
      .find((x) => x.id === 'dsho-test-route')
      .onChange({ target: { value } })
  assert.equal(send().disabled, true)
  pick('1:b')
  send().onClick()
  assert.deepEqual(sent, [])
  assert.ok(confirm())
  data.routes.pop()
  assert.equal(send().disabled, true)
  assert.equal(confirm(), undefined)
  pick('1:a')
  send().onClick()
  await confirm().onClick()
  assert.deepEqual(sent, [['test', 'a']])
})

test('bulk preferences freeze IDs and revisions, and undo only confirmed writes', async () => {
  const render = host('components/CompareBots')
  const accounts = ['a', 'b', 'c'].map((id) => ({
    label: 'same',
    id,
    revision: id + '1',
    botUid: 'bot_' + id,
    permission: 'text-only',
    cwd: '/private/' + id,
    sendMode: id === 'a' ? 'steer' : 'queue',
    progressExpansion: 'collapsed',
    progressDetail: 'minimal',
  }))
  const changes = []
  const api = {
    updateAccount: async (id, body) => {
      changes.push([id, body.revision, body.account.sendMode])
      assert.deepEqual(Object.keys(body.account).sort(), ['progressDetail', 'progressExpansion', 'sendMode'])
      if (id === 'c') throw Error('stale')
      return { account: { id, revision: id + '2' } }
    },
  }
  const ui = () => render('CompareBots', { accounts, api, refresh: async () => {} })
  ui()
    .find((n) => n.type === 'select')
    .onChange({ target: { value: 'a' } })
  for (const i of [0, 1])
    ui()
      .filter((n) => n.type === 'checkbox')
      [i].onChange({ target: { checked: true } })
  ui()
    .find((n) => n.children === t('changePreview'))
    .onClick()
  assert.equal(changes.length, 0)
  const confirm = () =>
    ui()
      .find((n) => Array.isArray(n.children) && n.children[0] === t('confirm'))
      .onClick()
  await confirm()
  assert.deepEqual(changes, [
    ['b', 'b1', 'steer'],
    ['c', 'c1', 'steer'],
  ])
  ui()
    .find((n) => n.children === t('multiUndo'))
    .onClick()
  await confirm()
  assert.deepEqual(changes.at(-1), ['b', 'b2', 'queue'])
  assert.equal(changes.length, 3)
})
