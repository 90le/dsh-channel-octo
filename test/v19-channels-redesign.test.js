import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { OctoClient } from '../src/octo.js'
import { registerWeb } from '../src/web.js'
import { createOverridesView } from '../src/overrides-view.js'
import { createAccountEditor } from '../src/account-editor.js'

const ROOT = '/api/dsh-channel-octo'
const TRUSTED = { 'x-dsh-octo-client': '1' }

test('OctoClient.listJoinedChannels fetches groups and topics with names and skips App Bots', async () => {
  const groupNo = 'a'.repeat(32)
  const topicId = `${groupNo}____123456789012345`
  const fakeFetch = async url => {
    const href = String(url)
    if (href.includes('/v1/bot/groups?')) {
      return new Response(JSON.stringify([{ group_no: groupNo, space_id: 'sp_1' }]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (href.endsWith(`/v1/bot/groups/${groupNo}`)) {
      return new Response(JSON.stringify({ group_no: groupNo, name: '研发讨论群', status: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (href.includes(`/v1/bot/groups/${groupNo}/threads?`)) {
      return new Response(JSON.stringify({
        count: 1,
        list: [{ group_no: groupNo, channel_type: 5, channel_id: topicId, name: '发布子区', status: 1 }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('{}', { status: 404 })
  }

  const client = new OctoClient({ apiBase: 'https://octo.example.com/api', token: 'bf_fixture_token', fetchImpl: fakeFetch })
  const res = await client.listJoinedChannels({ botKind: 'user', spaceId: 'sp_1' })
  assert.equal(res.groups.length, 1)
  assert.equal(res.groups[0].name, '研发讨论群')
  assert.equal(res.topics.length, 1)
  assert.equal(res.topics[0].name, '发布子区')
  assert.equal(res.topics[0].groupName, '研发讨论群')

  const appRes = await client.listJoinedChannels({ botKind: 'app', spaceId: null })
  assert.deepEqual(appRes, { groups: [], topics: [] })
})

test('GET /accounts/:id/channels enforces auth, CSRF, no-store, refresh, and redacts secrets', async () => {
  let capturedRefresh = null
  const secret = 'bf_LEAKED_CHANNEL_TOKEN_123'
  let handler
  const ctx = {
    webServer: { register(spec) { handler = spec.handler; return () => {} } },
    get: name => name === 'connection' ? { requestRejection: () => undefined } : undefined,
  }
  registerWeb(ctx, {
    overview: () => ({}),
    listChannels: async (_id, opts) => {
      capturedRefresh = opts?.refresh ?? false
      return {
        accountId: 'legacy',
        liveFetched: true,
        channels: [{ channelType: 2, channelId: 'g1', name: `Group ${secret}`, source: 'live' }],
      }
    },
  })
  const call = async (url, headers = {}) => {
    const req = Readable.from([])
    req.method = 'GET'; req.url = url; req.headers = headers
    let status = 0, resHeaders = {}, text = ''
    await handler(req, { writeHead(c, h) { status = c; resHeaders = h }, end(ch = '') { text += ch } })
    return { status, headers: resHeaders, text }
  }

  assert.equal((await call(`${ROOT}/accounts/legacy/channels`)).status, 403)
  const ok = await call(`${ROOT}/accounts/legacy/channels?refresh=1`, TRUSTED)
  assert.equal(ok.status, 200)
  assert.equal(ok.headers['Cache-Control'], 'no-store')
  assert.equal(capturedRefresh, true)
  assert.ok(!ok.text.includes(secret))
})

test('OverridesView renders multi-group header, fetch button, add button, and clean empty state', () => {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) })
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: h,
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useRef: v => ({ current: v }),
  }
  const View = createOverridesView(React, { Button: 'button', Input: 'input' })
  const text = JSON.stringify(View({
    accountId: 'legacy',
    options: { models: [{ provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek' }], agentPresets: [{ id: 'standard', label: '标准模式' }] },
    request: async () => ({}),
    lang: 'zh',
  }))
  assert.match(text, /拉取 Bot 群聊/)
  assert.match(text, /\+ 添加群\/子区定制/)
  assert.match(text, /已定制 0 个/)
})

test('AccountEditor add mode renders clean 3-step wizard bar without duplicate OverridesView', () => {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) })
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: h,
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useId: () => 'wiz',
    useRef: v => ({ current: v }),
  }
  const Editor = createAccountEditor(React, { Button: 'button', Input: 'input' })
  const node = Editor({
    account: null,
    options: { workspaces: [], models: [], policies: [], agentPresets: [] },
    allowCredentials: true,
    lang: 'zh',
    onVerify: async () => ({}),
    onSave: async () => {},
    onCancel: () => {},
  })
  const text = JSON.stringify(node.type(node.props))
  assert.match(text, /dsho-wizard-steps/)
  assert.doesNotMatch(text, /按群单独定制/)
})
