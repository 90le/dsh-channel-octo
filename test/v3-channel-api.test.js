import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assertEditableDisplayCard,
  CHANNEL_API_OPERATIONS,
  ChannelApi,
  ChannelApiError,
  normalizeDisplayCard,
  normalizeRichtextBlocks,
  renderDisplayCard,
} from '../src/infra/channel-api/index.ts'
import { brandOctoError, OctoError } from '../src/infra/octo/index.ts'

const GROUP_A = '11111111111111111111111111111111'

function makeMockRequest(overrides = {}) {
  const calls = []
  const request = async (path, body, _signal, options = {}) => {
    const parsedBody = typeof body === 'string' ? JSON.parse(body) : body
    calls.push({ path, method: options.method ?? (body === undefined ? 'GET' : 'POST'), body: parsedBody })
    if (overrides[path]) return overrides[path](parsedBody, options)
    if (path.startsWith('/v1/bot/groups?')) {
      return [{ group_no: GROUP_A, space_id: 'space_1', name: 'Ops Group', status: 1 }]
    }
    if (path === `/v1/bot/groups/${GROUP_A}/members`) {
      return [
        { uid: 'owner_1', name: 'Owner', robot: 0, role: 1 },
        { uid: 'user_2', name: 'Member', robot: 0, role: 0 },
        { uid: 'bot_u1', name: 'Bot', robot: 1, role: 0 },
      ]
    }
    if (path === `/v1/bot/groups/${GROUP_A}`) {
      return { group_no: GROUP_A, name: 'Ops Group', notice: 'hello', status: 1 }
    }
    if (path === `/v1/bot/groups/${GROUP_A}/md`) {
      if (options.method === 'PUT') return { version: 5 }
      return { content: '# Rules', version: 4 }
    }
    if (path === '/v1/bot/messages/sync') {
      return { messages: [{ message_id: '100', message_seq: 1, from_uid: 'owner_1', channel_type: 1, channel_id: 'owner_1', payload: { type: 1, content: 'hi' } }], more: false }
    }
    if (path === '/v1/bot/users/batch') {
      return { users: [{ uid: 'owner_1', name: 'Owner', status: 1, robot: 0 }], missing_uids: [] }
    }
    if (path.startsWith('/v1/bot/messages/person/owner_1/')) {
      return { message_id: '100', message_seq: 1, from_uid: 'owner_1', channel_type: 1, channel_id: 'owner_1', payload: { type: 1, content: 'hi' } }
    }
    if (path === '/v1/bot/sendMessage') {
      return { message_id: '9007199254740999' }
    }
    if (path === '/v1/bot/voice/context') {
      if (options.method === 'PUT' || options.method === 'DELETE') return { status: 200 }
      return { status: 200, has_context: true, context: '术语表', updated_at: '2026-12-25T00:00:00Z' }
    }
    if (path.startsWith('/v1/bot/space/principals/')) {
      const uid = decodeURIComponent(path.split('/').pop().split('?')[0])
      return { uid, principal_type: uid === 'bot_u1' ? 'user_bot' : 'human' }
    }
    return { status: 200, ok: true }
  }
  return { request, calls }
}

test('registry excludes removed features: NO webhooks, NO OBO send/scopes, NO deferred forms', () => {
  const names = CHANNEL_API_OPERATIONS.map((op) => op.name)
  assert.ok(names.length >= 40, `expected >= 40 ops, got ${names.length}`)
  assert.equal(names.some((n) => n.startsWith('webhooks.')), false, 'webhooks.* must be excluded')
  assert.equal(names.some((n) => n.startsWith('obo.')), false, 'obo.* must be excluded')
  assert.equal(names.some((n) => n.includes('deferred')), false, 'deferred forms must be excluded')
})

test('strict User Bot vs App Bot isolation', async () => {
  const { request } = makeMockRequest()
  const appApi = new ChannelApi({
    request,
    config: { botUid: 'app_demo_bot', spaceId: null, botKind: 'app', ownerUid: 'owner_1' },
  })
  const userApi = new ChannelApi({
    request,
    config: { botUid: 'bot_u1', spaceId: 'space_1', botKind: 'user', ownerUid: 'owner_1' },
  })

  // App Bot supports DM inspection & cards, rejects group/thread/search/voice/discovery/target ops
  assert.equal(appApi.supports('inspect'), true)
  assert.equal(appApi.supports('messages.recent'), true)
  assert.equal(appApi.supports('cards.registry.list'), true)
  assert.equal(appApi.supports('groups.list'), false)
  assert.equal(appApi.supports('threads.list'), false)
  assert.equal(appApi.supports('messages.search'), false)
  assert.equal(appApi.supports('messages.search_authorized'), false)
  assert.equal(appApi.supports('messages.send_target'), false)
  assert.equal(appApi.supports('voice.context.read'), false)
  assert.equal(appApi.supports('spaces.current'), false)

  assert.equal(userApi.supports('groups.list'), true)
  assert.equal(userApi.supports('messages.search'), true)
  assert.equal(userApi.supports('messages.search_authorized'), true)
  assert.equal(userApi.supports('voice.context.read'), true)

  // Runtime dispatch blocks App Bot from group ops & group routes
  await assert.rejects(
    () => appApi.dispatch({ channel_type: 1, channel_id: 'owner_1' }, 'owner_1', 'groups.list', {}),
    (err) => err instanceof ChannelApiError && err.code === 'api_unsupported',
  )
  await assert.rejects(
    () => appApi.dispatch({ channel_type: 2, channel_id: GROUP_A }, 'owner_1', 'inspect', {}),
    (err) => err instanceof ChannelApiError && err.code === 'api_unsupported',
  )
})

test('middleware pipeline: schema validation, revoke, audit receipts, and cache invalidation', async () => {
  const { request } = makeMockRequest()
  const audits = []
  let rulesInvalidated = 0
  const api = new ChannelApi({
    request,
    config: { botUid: 'bot_u1', spaceId: 'space_1', botKind: 'user', ownerUid: 'owner_1' },
    invalidateRules: () => { rulesInvalidated++ },
    onAudit: (r) => audits.push(r),
  })

  // Unknown key rejected by schemaValidate
  await assert.rejects(
    () => api.dispatch({ channel_type: 2, channel_id: GROUP_A }, 'owner_1', 'rules.edit', { content: 'hi', evil: true }),
    (err) => err instanceof ChannelApiError && err.code === 'invalid_arguments',
  )
  // Prototype pollution key rejected
  const protoInput = JSON.parse('{"content":"ok","__proto__":{"polluted":true}}')
  await assert.rejects(
    () => api.dispatch({ channel_type: 2, channel_id: GROUP_A }, 'owner_1', 'rules.edit', protoInput),
    (err) => err instanceof ChannelApiError && err.code === 'invalid_arguments',
  )

  // Valid mutating op succeeds and invalidates rules cache
  const editRes = await api.dispatch({ channel_type: 2, channel_id: GROUP_A }, 'owner_1', 'rules.edit', { content: '# New' })
  assert.deepEqual(editRes, { ok: true, version: 5 })
  assert.equal(rulesInvalidated, 1)

  // Non-admin member rejected for rules.edit
  await assert.rejects(
    () => api.dispatch({ channel_type: 2, channel_id: GROUP_A }, 'user_2', 'rules.edit', { content: '# Hijack' }),
    (err) => err instanceof ChannelApiError && err.code === 'requester_admin_required',
  )

  // Audit receipts recorded cleanly
  assert.equal(audits.length, 4)
  assert.equal(audits[2].ok, true)
  assert.equal(audits[2].mutating, true)
  assert.equal(audits[3].code, 'requester_admin_required')

  // Revoke fails closed
  api.revoke()
  await assert.rejects(
    () => api.dispatch({ channel_type: 2, channel_id: GROUP_A }, 'owner_1', 'rules.read', {}),
    (err) => err instanceof ChannelApiError && err.code === 'account_configuration_changed',
  )
})

test('cards codec: guards secrets, unsafe links, and editable display card boundaries', () => {
  assert.throws(
    () => normalizeDisplayCard({ blocks: [{ type: 'text', text: 'token bf_super_secret_1234567890' }] }),
    (err) => err instanceof OctoError && err.code === 'display_card_sensitive_content',
  )
  assert.throws(
    () => normalizeDisplayCard({ blocks: [{ type: 'link', text: 'evil', url: 'https://localhost:8080/a' }] }),
    (err) => err instanceof OctoError && err.code === 'display_card_unsafe_link',
  )
  assert.throws(
    () => normalizeRichtextBlocks([{ type: 'image', url: 'http://example.com/a.png', width: 10, height: 10 }]),
    (err) => err instanceof OctoError && err.code === 'display_card_unsafe_link',
  )

  const normalized = normalizeDisplayCard({
    title: 'Summary',
    blocks: [{ type: 'facts', items: [{ label: 'Status', value: 'OK' }] }],
  })
  const rendered = renderDisplayCard(normalized, {
    enabled: true,
    card_version: '1.5',
    config: { card_enabled: true, display_enabled: true },
    profiles: ['octo/v1'],
    elements: ['TextBlock', 'FactSet'],
    actions: [],
  })
  assert.equal(rendered.frame.profile, 'octo/v1')
  assert.doesNotThrow(() => assertEditableDisplayCard({ type: 17, ...rendered.frame }))
})

test('authorized search fails closed outside DM or when server lacks delegated support; voice context owner DM only', async () => {
  const { request } = makeMockRequest({
    '/v1/bot/messages/_search_global_messages': () => {
      throw brandOctoError(new OctoError('http_403', 403), {
        status: 403,
        apiCode: 'api_permission_denied',
        officialCode: 'err.server.bot_api.not_group_member',
      })
    },
  })
  const api = new ChannelApi({
    request,
    config: { botUid: 'bot_u1', spaceId: 'space_1', botKind: 'user', ownerUid: 'owner_1' },
  })

  await assert.rejects(
    () => api.dispatch({ channel_type: 2, channel_id: GROUP_A }, 'owner_1', 'messages.search_authorized', {
      targets: [{ channel_type: 2, channel_id: GROUP_A }],
      keyword: 'secret',
    }),
    (err) => err instanceof ChannelApiError && err.code === 'private_search_required',
  )
  await assert.rejects(
    () => api.dispatch({ channel_type: 1, channel_id: 'owner_1' }, 'owner_1', 'messages.search_authorized', {
      targets: [{ channel_type: 2, channel_id: GROUP_A }],
      keyword: 'report',
    }),
    (err) => err instanceof ChannelApiError && err.code === 'delegated_search_unavailable',
  )

  // Voice context succeeds for verified owner DM, fails for non-owner DM or group
  const vc = await api.dispatch({ channel_type: 1, channel_id: 'owner_1' }, 'owner_1', 'voice.context.read', {})
  assert.equal(vc.has_context, true)
  await assert.rejects(
    () => api.dispatch({ channel_type: 1, channel_id: 'user_2' }, 'user_2', 'voice.context.read', {}),
    (err) => err instanceof ChannelApiError && err.code === 'owner_dm_required',
  )
})

test('buildToolSpecs exposes real JSON Schema parameters from contract definitions', () => {
  const { request } = makeMockRequest({})
  const api = new ChannelApi({
    request,
    config: { botUid: 'bot_u1', spaceId: 'space_1', botKind: 'user', ownerUid: 'owner_1', allowFiles: true },
  })
  const built = api.buildToolSpecs({ channel_type: 1, channel_id: 'owner_1' }, 'owner_1')
  const searchSpec = built.specs.find((spec) => spec.name === 'octo_messages_search')
  assert.ok(searchSpec, 'octo_messages_search must be exposed')
  assert.equal(searchSpec.parameters.type, 'object')
  assert.ok(Object.keys(searchSpec.parameters.properties).length > 0, 'search tool must expose real properties')
  assert.ok('keyword' in searchSpec.parameters.properties)

  const targetFileSpec = built.specs.find((spec) => spec.name === 'octo_messages_send_target_file')
  assert.ok(targetFileSpec, 'octo_messages_send_target_file must be exposed for owner DM with allowFiles')
  assert.ok('target' in targetFileSpec.parameters.properties)
  assert.ok('path' in targetFileSpec.parameters.properties)
  assert.ok(Array.isArray(targetFileSpec.parameters.required))
  assert.ok(targetFileSpec.parameters.required.includes('target'))
  assert.ok(targetFileSpec.parameters.required.includes('path'))
  assert.ok(built.guidance.includes('present'))
})
