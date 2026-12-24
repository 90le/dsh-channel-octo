import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createStudioView } from '../src/studio-view.js'
import { isWafBlocked } from '../src/api-errors.js'

test('progress.js uses concise running label without redundant DSH prefix', () => {
  const source = readFileSync(new URL('../src/progress.js', import.meta.url), 'utf8')
  assert.match(source, /running:\s*'正在处理'/)
  assert.doesNotMatch(source, /running:\s*'DSH 正在处理'/)
})

test('client.js registers all DSH 0.3.x studio/settings slots and wires openSession', () => {
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  for (const slot of ['main', 'sidebar.panellist', 'sidebar.panellist.trailing', 'settings.section', 'sidebar.footer.action']) {
    assert.ok(source.includes(`ctx.slots.inject('${slot}'`), `missing slot ${slot}`)
  }
  assert.match(source, /openSession:\s*async id =>/)
})

test('StudioView renders recent conversations with jump action and slash-command cheat-sheet', () => {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) })
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: h,
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useRef: v => ({ current: v }),
  }
  let opened = ''
  const StudioView = createStudioView(React, { Button: 'button', Input: 'input' }, {
    request: async () => ({}),
  })
  const tree = StudioView({
    lang: 'zh',
    data: {
      accounts: [{ id: 'legacy', label: 'Main Bot', enabled: true, status: 'online' }],
      conversations: [{ id: 'sess_1', type: 2, address: 'g1', name: '产品讨论群', state: 'sent' }],
    },
    request: async () => ({}),
    refresh: () => {},
    openSession: id => { opened = id },
  })
  const text = JSON.stringify(tree)
  assert.match(text, /最近活跃会话/)
  assert.match(text, /产品讨论群/)
  assert.match(text, /聊天快捷命令速查/)
  assert.match(text, /\/compact/)
  assert.match(text, /\/model/)

  const findOpen = node => {
    if (!node || typeof node !== 'object') return null
    if (node.type === 'button' && node.children?.includes('打开对话')) return node
    for (const ch of node.children ?? []) {
      const hit = findOpen(ch)
      if (hit) return hit
    }
    return null
  }
  const btn = findOpen(tree)
  assert.ok(btn)
  btn.props.onClick()
  assert.equal(opened, 'sess_1')
})

test('WAF 403 classifier fails closed on unbranded/forged objects and official JSON errors', () => {
  assert.equal(isWafBlocked({ status: 403, body: '<html>403 Forbidden</html>' }), false)
  assert.equal(isWafBlocked({ status: 403, code: 'err.server.bot_api.bot_unavailable' }), false)
  assert.equal(isWafBlocked(null), false)
})
