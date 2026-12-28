import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BotSupervisor } from '../src/app/index.ts'

const owner = 'owner_1'
const group = 'b'.repeat(32)
const dm = { channel_type: 1, channel_id: owner }
const messageId = '9223372036854775701'
const sourcePath = '/bot/messages/person/' + owner + '/' + messageId
const verifyPath = '/auth/verify-bot'

async function runtime(t, kind) {
  const dataDir = mkdtempSync(join(tmpdir(), 'octo-verification-'))
  const credentials = new Map()
  const state = {
    identity: { bot_uid: 'bot_user_1', owner_uid: owner, space_id: 'space_1' },
    source: { ...dm, message_id: messageId, message_seq: 1, from_uid: owner, payload: { type: 1, content: 'hello' } },
    role: 1, runs: 0, replies: 0, calls: [], afterRun: undefined,
  }
  const groupInfo = { group_no: group, space_id: 'space_1', name: 'Team', status: 1 }
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname.split('/v1')[1]
    state.calls.push(path)
    if (path === verifyPath) return Response.json(state.identity)
    if (path === '/bot/register') return Response.json({
      robot_id: 'app_test_bot', owner_uid: owner, im_token: 'mock', ws_url: 'wss://example.invalid/',
    })
    if (path === '/bot/users/batch') return Response.json({ users: [{ uid: owner, status: 1, robot: 0 }], missing_uids: [] })
    if (path === '/bot/messages/sync') return Response.json({ messages: [state.source] })
    if (path === sourcePath) return Response.json(state.source)
    if (path === '/bot/sendMessage') {
      if (JSON.parse(init.body).payload.type === 1) state.replies++
      return Response.json({ message_id: String(9000 + state.calls.length) })
    }
    if (path === '/bot/readReceipt' || path === '/bot/message/edit') return Response.json({ status: 200 })
    if (path.startsWith('/bot/space/principals/')) {
      const uid = path.split('/').at(-1)
      return Response.json({ uid, principal_type: uid === owner ? 'human' : 'user_bot' })
    }
    if (path === '/bot/space/members') return Response.json([{ uid: owner, name: 'Owner', robot: 0 }])
    if (path === '/bot/groups') return Response.json([groupInfo])
    if (path === '/bot/groups/' + group) return Response.json(groupInfo)
    if (path === '/bot/groups/' + group + '/members') return Response.json([
      { uid: owner, role: state.role, robot: 0 },
      { uid: 'bot_user_1', role: 0, robot: 1 },
    ])
    if (path === '/bot/groups/' + group + '/threads') {
      const list = state.threads ?? []
      return Response.json({ count: list.length, list })
    }
    if (path === '/bot/resolve/targets') return Response.json({
      candidates: [{ channel_type: 2, channel_id: group, group_no: group }], truncated: false,
    })
    throw new Error('unexpected_test_request')
  }
  const supervisor = new BotSupervisor({
    ctx: { get: () => undefined }, dataDir, disableRealtime: true, fetchImpl,
    credentials: { set: async (k, v) => credentials.set(k, v), resolve: async k => credentials.get(k), unset: async k => credentials.delete(k) },
    createDshHost: () => ({
      run: async (session, _text, created) => {
        if (!session.created) await created()
        state.runs++
        await state.afterRun?.()
        return 'reply'
      },
    }),
  })
  t.after(async () => {
    await supervisor.stop()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const { account } = await supervisor.createAccount({
    revision: supervisor.overview().accountRevision,
    account: { label: 'Test', token: (kind === 'app' ? 'app_' : 'bf_') + 'x'.repeat(36), cwd: dataDir },
  })
  await supervisor.start()
  const rt = supervisor.getRuntime(account.id)
  assert.ok(rt)
  state.calls.length = 0
  async function turn() {
    const { seq } = rt.store.addJob('7001', { sender: owner, messageId, messageSeq: 1, text: 'hello' })
    await rt.turnRunner.execute(rt.store.getJob(seq), new AbortController().signal)
    const { state: status, issue } = rt.store.getJob(seq)
    return [status, issue, state.runs, state.replies, state.calls.filter(p => p === sourcePath).length]
  }
  return { rt, state, turn, supervisor }
}

test('App DM confirms source before running and again before delivery', async t => {
  const { turn } = await runtime(t, 'app')
  assert.deepEqual(await turn(), ['sent', null, 1, 1, 2])
})

test('metrics are calculated only for interested subscribers and retain the same snapshot', async t => {
  const { rt, supervisor, turn } = await runtime(t, 'user')
  const metrics = t.mock.method(rt.telemetry, 'metrics')
  let listening = false
  const seen = []
  const unsubscribe = supervisor.subscribeEvents(event => {
    if (event.type === 'metrics.updated') seen.push(event)
  }, () => listening)
  const before = supervisor.overviewVersion
  await turn()
  assert.equal(metrics.mock.callCount(), 0)
  assert.equal(seen.length, 0)
  assert.ok(supervisor.overviewVersion > before)
  listening = true
  const { seq } = rt.store.addJob('7020', { sender: owner, messageId: '7019', messageSeq: 2, text: 'again' })
  await rt.turnRunner.execute(rt.store.getJob(seq), new AbortController().signal)
  assert.equal(seen.length, 1)
  assert.equal(metrics.mock.callCount(), 1)
  assert.equal(seen[0].metrics.turnsSucceeded, 2)
  unsubscribe()
})

for (const [reason, patch] of [
  ['revoked', { revoked: 1 }],
  ['wrong DM', { channel_id: 'other' }],
  ['wrong message', { message_id: '1234' }],
  ['bot-authored source', { from_uid: 'app_test_bot' }],
]) {
  test('App DM denies ' + reason + ' at source verification', async t => {
    const { turn, state } = await runtime(t, 'app')
    Object.assign(state.source, patch)
    assert.deepEqual(await turn(), ['ignored', 'admission_denied', 0, 0, 1])
  })
}

test('App DM revocation during execution blocks the reply', async t => {
  const { turn, state } = await runtime(t, 'app')
  state.afterRun = () => { state.source.revoked = 1 }
  assert.deepEqual(await turn(), ['ignored', 'delivery_access_revoked', 1, 0, 2])
})

test('Owner DM discovery checks the account live for each operation', async t => {
  const { rt, state } = await runtime(t, 'user')
  const checks = [
    ['spaces.current', {}, r => r.space_id === 'space_1'],
    ['space.principals.get', { uid: owner }, r => r.principal.uid === owner],
    ['space.members.list', {}, r => r.members[0].uid === owner],
    ['groups.list_joined', {}, r => r.groups[0].group_no === group],
    ['groups.info_joined', { group_no: group }, r => r.group.name === 'Team'],
    ['groups.members_joined', { group_no: group }, r => r.members.length === 2],
    ['groups.resolve_targets', { name: 'Team' }, r => r.candidates[0].channel_id === group],
    ['groups.threads.list', { group_no: group }, r => r.threads.length === 0],
  ]
  const results = []
  for (const [op, args, valid] of checks) {
    const result = await rt.channelApi.dispatch(dm, owner, op, args).then(valid, error => error.code)
    results.push([op, result])
  }
  assert.deepEqual(results, checks.map(([op]) => [op, true]))
  assert.equal(state.calls.filter(p => p === verifyPath).length, checks.length)
})

test('Owner DM discovery refuses changed owner, space or bot before reading any data', async t => {
  const { rt, state } = await runtime(t, 'user')
  for (const key of ['owner_uid', 'space_id', 'bot_uid']) {
    const previous = state.identity[key]
    state.identity[key] = 'changed'
    await assert.rejects(rt.channelApi.dispatch(dm, owner, 'groups.list_joined'), { code: 'discovery_account_unverified' })
    state.identity[key] = previous
  }
  assert.deepEqual(state.calls, [verifyPath, verifyPath, verifyPath])
})

test('Owner DM discovery enforces requester, DM scope, group admin and App exclusion', async t => {
  const { rt, state } = await runtime(t, 'user')
  const app = await runtime(t, 'app')
  await assert.rejects(app.rt.channelApi.dispatch(dm, owner, 'spaces.current'), { code: 'api_unsupported' })
  await assert.rejects(rt.channelApi.dispatch(dm, 'other', 'spaces.current'), { code: 'owner_dm_required' })
  await assert.rejects(rt.channelApi.dispatch({ channel_type: 2, channel_id: group }, owner, 'spaces.current'), { code: 'private_operation_required' })
  assert.equal(state.calls.length + app.state.calls.length, 0)
  state.role = 0
  await assert.rejects(rt.channelApi.dispatch(dm, owner, 'groups.info_joined', { group_no: group }), { code: 'discovery_target_not_allowed' })
  assert.ok(!state.calls.includes('/bot/groups/' + group))
})

test('Removing a group at runtime immediately restricts channel and owner discovery tools', async t => {
  const { supervisor, rt, state } = await runtime(t, 'user')
  const route = { channel_type: 2, channel_id: group }
  assert.equal((await rt.channelApi.dispatch(route, owner, 'inspect')).group.group_no, group)
  await supervisor.saveAccountRules(rt.accountId, {
    revision: rt.entry.revision, settings: { channelPolicy: 'allowlist', allowedGroupIds: [] },
  })
  state.calls.length = 0
  await assert.rejects(rt.channelApi.dispatch(route, owner, 'inspect'), { code: 'route_not_allowed' })
  for (const op of ['groups.info_joined', 'groups.members_joined', 'groups.threads.list']) {
    await assert.rejects(rt.channelApi.dispatch(dm, owner, op, { group_no: group }), { code: 'route_not_allowed' })
  }
  assert.ok(!state.calls.some(p => p.startsWith('/bot/groups/')))
})

test('Owner discovery filters unauthorized child topics under a permitted group', async t => {
  const { supervisor, rt, state } = await runtime(t, 'user')
  state.threads = ['1000000000000001', '1000000000000002'].map(short_id => ({
    short_id, group_no: group, channel_type: 5, channel_id: group + '____' + short_id, creator_uid: owner, status: 1,
  }))
  const allowed = state.threads[1].channel_id
  await supervisor.saveAccountRules(rt.accountId, {
    revision: rt.entry.revision,
    settings: { channelPolicy: 'allowlist', allowedGroupIds: [group], allowedThreadIds: [allowed] },
  })
  const result = await rt.channelApi.dispatch(dm, owner, 'groups.threads.list', { group_no: group })
  assert.deepEqual(result.threads.map(row => row.channel_id), [allowed])
})

test('Removing an owner from the sender allowlist also blocks discovery and previously mounted tools', async t => {
  const { supervisor, rt, state } = await runtime(t, 'user')
  await supervisor.updateAccount(rt.accountId, {
    revision: rt.entry.revision, account: { senderPolicy: 'allowlist', allowedUids: [owner, 'other'] },
  })
  await supervisor.updateAccount(rt.accountId, {
    revision: rt.entry.revision, account: { senderPolicy: 'allowlist', allowedUids: ['other', 'other'] },
  })
  for (const op of ['inspect', 'spaces.current']) {
    await assert.rejects(rt.channelApi.dispatch(dm, owner, op), { code: 'requester_not_allowed' })
  }
  assert.equal(state.calls.length, 0)
})

test('A queued DM cannot bypass an updated sender allowlist', async t => {
  const { supervisor, rt, turn, state } = await runtime(t, 'user')
  await supervisor.updateAccount(rt.accountId, {
    revision: rt.entry.revision, account: { senderPolicy: 'allowlist', allowedUids: ['other'] },
  })
  assert.deepEqual(await turn(), ['ignored', 'admission_denied', 0, 0, 0])
  assert.deepEqual(state.calls, [])
})

test('Tightening sender policy during a turn blocks delivery without rerunning it', async t => {
  const { supervisor, rt, turn, state } = await runtime(t, 'user')
  state.afterRun = () => supervisor.updateAccount(rt.accountId, {
    revision: rt.entry.revision, account: { senderPolicy: 'allowlist', allowedUids: ['other'] },
  })
  assert.deepEqual(await turn(), ['ignored', 'delivery_access_revoked', 1, 0, 0])
})
