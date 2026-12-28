import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { zh } from '../src/web/i18n/zh.ts'
import { en } from '../src/web/i18n/en.ts'
import { detectLang, errorText, makeTranslator, translate } from '../src/web/i18n/index.ts'
import {
  applyOverview,
  applySseEvent,
  createInitialState,
  selectAccountsList,
  selectConversationsList,
  selectKpiTotals,
  StudioStore,
} from '../src/web/store/sse-store.ts'
import { ApiError, createApiClient } from '../src/web/store/api-client.ts'
import { computeVirtualWindow } from '../src/web/components/virtual-math.ts'
import { filterChannels } from '../src/web/components/channel-filter.ts'
import {
  filterSessionList,
  filterTaskWorkspaces,
  isSyntheticOctoWorkspace,
  OCTO_FOLDER_PREFIX,
  OCTO_PATH_PREFIX,
  projectOctoWorkspaces,
} from '../src/web/components/octo-tree-projection.ts'

const root = resolve(fileURLToPath(import.meta.url), '../..')

function makeMetrics(overrides = {}) {
  return {
    turnsTotal: 10,
    turnsSucceeded: 8,
    turnsFailed: 1,
    turnsStopped: 1,
    activeTurns: 2,
    avgTtftMs: 420,
    p95TtftMs: 900,
    avgDurationMs: 2500,
    p95DurationMs: 5000,
    wsReconnects: 0,
    wafBlocks: 0,
    rateLimited429Count: 0,
    contextTruncations: 0,
    questionWaits: 0,
    approvalWaits: 0,
    compactions: 0,
    reviewCount: 0,
    ...overrides,
  }
}

function makeAccount(id, overrides = {}) {
  return {
    id,
    label: `Bot ${id.slice(0, 4)}`,
    enabled: true,
    status: 'online',
    botUid: `bf_${id.slice(0, 6)}`,
    spaceId: null,
    botKind: 'user',
    cwd: '/workspace',
    transport: 'websocket',
    provider: 'deepseek',
    model: 'deepseek-chat',
    reasoningEffort: 'medium',
    permission: 'standard',
    agentPreset: 'standard',
    toolScope: 'private',
    idleMinutes: 30,
    progressExpansion: 'collapsed',
    sendMode: 'queue',
    dmCommands: 'safe',
    groupCommands: 'safe',
    allowFiles: true,
    autoTranscribeVoice: false,
    senderPolicy: 'octo',
    allowedUids: [],
    revision: 'rev-1',
    config: {
      botUid: `bf_${id.slice(0, 6)}`,
      spaceId: null,
      botKind: 'user',
      apiBase: 'https://im.deepminer.com.cn/api',
      cwd: '/workspace',
      transport: 'websocket',
      senderPolicy: 'octo',
      channelPolicy: 'joined',
      mentionPolicy: 'required',
      threadRuleMode: 'inherit-group',
      progress: 'auto',
      progressExpansion: 'collapsed',
      timeoutMs: 180_000,
      maxConcurrentTurns: 3,
      autoTranscribeVoice: false,
      allowedUids: [],
      allowedGroupIds: [],
      allowedThreadIds: [],
    },
    metrics: makeMetrics(),
    ...overrides,
  }
}

function makeOverview() {
  return {
    version: 5,
    uiVersion: 'abc123',
    accountRevision: 'rev-1',
    canManage: true,
    credentialAvailable: true,
    server: {
      current: 'https://im.deepminer.com.cn/api',
      pending: 'https://im.deepminer.com.cn/api',
      default: 'https://im.deepminer.com.cn/api',
    },
    accounts: [
      makeAccount('11111111-1111-1111-1111-111111111111', { label: 'Alpha' }),
      makeAccount('22222222-2222-2222-2222-222222222222', { label: 'Beta', status: 'disabled', metrics: makeMetrics({ turnsTotal: 4, activeTurns: 0, avgTtftMs: 600, p95TtftMs: 1200, reviewCount: 1 }) }),
    ],
    conversations: [
      { id: 'c1', accountId: '11111111-1111-1111-1111-111111111111', accountLabel: 'Alpha', type: 2, address: 'g1', name: 'Group One', historical: false, updatedAt: 100 },
      { id: 'c2', accountId: '22222222-2222-2222-2222-222222222222', accountLabel: 'Beta', type: 1, address: 'u1', name: 'Alice', historical: false, updatedAt: 200 },
    ],
  }
}

describe('v3 web i18n', () => {
  it('has 100% key parity between zh and en with non-empty strings', () => {
    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()
    assert.deepEqual(enKeys, zhKeys)
    for (const key of zhKeys) {
      assert.ok(zh[key].trim().length > 0, `zh.${key} must not be empty`)
      assert.ok(en[key].trim().length > 0, `en.${key} must not be empty`)
      // Check placeholder parity
      const zhVars = [...zh[key].matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort()
      const enVars = [...en[key].matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort()
      assert.deepEqual(enVars, zhVars, `placeholder mismatch for key "${key}"`)
    }
  })

  it('excludes legacy webhook/OBO/assistant/handoff keys', () => {
    const forbidden = /(webhook|obo|assistant|handoff|deferred)/i
    for (const key of Object.keys(zh)) {
      assert.equal(forbidden.test(key), false, `forbidden legacy key found: ${key}`)
    }
  })

  it('translates, interpolates, and detects language cleanly', () => {
    assert.equal(detectLang('zh-CN'), 'zh')
    assert.equal(detectLang('en-US'), 'en')
    assert.equal(detectLang(undefined), 'en')
    assert.equal(translate('en', 'kpiBotsSub', { total: 3 }), '3 configured')
    const tZh = makeTranslator('zh')
    assert.equal(tZh('kpiBotsSub', { total: 3 }), '共 3 个已配置')
    assert.equal(errorText(tZh, 'duplicate_bot'), zh.err_duplicate_bot)
    assert.equal(errorText(tZh, 'some_new_code'), '操作失败：some_new_code')
  })
})

describe('v3 normalized Delta SSE store', () => {
  it('hydrates overview and sorts conversations by updatedAt desc', () => {
    const state = applyOverview(createInitialState(), makeOverview(), '"etag-5"')
    assert.equal(state.version, 5)
    assert.equal(state.etag, '"etag-5"')
    assert.deepEqual(selectAccountsList(state).map((a) => a.label), ['Alpha', 'Beta'])
    assert.deepEqual(selectConversationsList(state).map((c) => c.id), ['c2', 'c1'])

    const kpis = selectKpiTotals(state)
    assert.equal(kpis.totalBots, 2)
    assert.equal(kpis.onlineBots, 1)
    assert.equal(kpis.activeTurns, 2)
    assert.equal(kpis.turnsTotal, 14)
    assert.equal(kpis.avgTtftMs, 510)
    assert.equal(kpis.p95TtftMs, 1200)
    assert.equal(kpis.reviewCount, 1)
  })

  it('applies all 8 typed Delta SSE events incrementally without unnecessary cloning', () => {
    const acc1 = '11111111-1111-1111-1111-111111111111'
    const acc2 = '22222222-2222-2222-2222-222222222222'
    let state = applyOverview(createInitialState(), makeOverview())
    const origAcc2Ref = state.accountsById[acc2]

    // 1. ready (same version -> not stale)
    state = applySseEvent(state, { type: 'ready', version: 5, ts: 1 })
    assert.equal(state.stale, false)
    assert.equal(state.sseState, 'open')

    // 2. account.status
    state = applySseEvent(state, { type: 'account.status', version: 6, accountId: acc1, status: 'reconnecting', connectionIssue: 'ws_drop', ts: 2 })
    assert.equal(state.accountsById[acc1].status, 'reconnecting')
    assert.equal(state.accountsById[acc1].connectionIssue, 'ws_drop')
    assert.equal(state.accountsById[acc2], origAcc2Ref) // untouched slice keeps reference

    // 3. account.updated
    const acc3 = '33333333-3333-3333-3333-333333333333'
    state = applySseEvent(state, { type: 'account.updated', version: 7, account: makeAccount(acc3, { label: 'Gamma', revision: 'rev-7' }), ts: 3 })
    assert.equal(state.accountIds.length, 3)
    assert.equal(state.accountRevision, 'rev-7')

    // 4. metrics.updated (including turnsTotal & wafBlocks)
    state = applySseEvent(state, {
      type: 'metrics.updated',
      version: 8,
      accountId: acc1,
      metrics: makeMetrics({ turnsTotal: 99, activeTurns: 4, wafBlocks: 3, reviewCount: 2 }),
      ts: 4,
    })
    assert.equal(state.accountsById[acc1].metrics.turnsTotal, 99)
    assert.equal(state.accountsById[acc1].metrics.wafBlocks, 3)
    assert.equal(selectKpiTotals(state).turnsTotal, 99 + 4 + 10)

    // 5. conversation.updated (re-sorts by updatedAt desc)
    state = applySseEvent(state, {
      type: 'conversation.updated',
      version: 9,
      conversation: { id: 'c1', accountId: acc1, accountLabel: 'Alpha', type: 2, address: 'g1', name: 'Group One', state: 'running', historical: false, updatedAt: 999 },
      ts: 5,
    })
    assert.deepEqual(selectConversationsList(state).map((c) => c.id), ['c1', 'c2'])
    assert.equal(state.conversationsById.c1.state, 'running')

    // 6. review.updated
    state = applySseEvent(state, { type: 'review.updated', version: 10, accountId: acc1, reviewCount: 7, ts: 6 })
    assert.equal(state.accountsById[acc1].metrics.reviewCount, 7)
    assert.equal(selectKpiTotals(state).reviewCount, 7 + 1 + 0)

    // 7. server.updated
    state = applySseEvent(state, { type: 'server.updated', version: 11, current: 'https://a.example/api', pending: 'https://b.example/api', ts: 7 })
    assert.equal(state.server.current, 'https://a.example/api')
    assert.equal(state.server.pending, 'https://b.example/api')

    // 8. snapshot.stale
    state = applySseEvent(state, { type: 'snapshot.stale', version: 12, reason: 'missed_events', ts: 8 })
    assert.equal(state.stale, true)
    assert.equal(state.version, 12)
  })

  it('StudioStore refresh supports ETag/304 without clearing state', async () => {
    const calls = []
    const api = createApiClient({
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        if (calls.length === 1) {
          return new Response(JSON.stringify(makeOverview()), {
            status: 200,
            headers: { 'Content-Type': 'application/json', ETag: '"v5"' },
          })
        }
        assert.equal(init.headers['If-None-Match'], '"v5"')
        return new Response(null, { status: 304, headers: { ETag: '"v5"' } })
      },
    })
    const store = new StudioStore()
    await store.refresh(api)
    assert.equal(store.getState().etag, '"v5"')
    assert.equal(store.getState().accountIds.length, 2)

    await store.refresh(api)
    assert.equal(store.getState().accountIds.length, 2)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].init.headers['X-DSH-Octo-Client'], '1')
    assert.equal(calls[0].init.credentials, 'same-origin')
    assert.equal(calls[0].init.cache, 'no-store')
  })

  it('api-client throws typed ApiError and honors AbortSignal', async () => {
    const api = createApiClient({
      fetchImpl: async (_url, init) => {
        if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        return new Response(JSON.stringify({ error: 'requeue_refused' }), { status: 409 })
      },
    })
    await assert.rejects(
      () => api.disposeReview('legacy', 1, 'requeue'),
      (err) => err instanceof ApiError && err.status === 409 && err.code === 'requeue_refused',
    )
    const ac = new AbortController()
    ac.abort()
    await assert.rejects(
      () => api.fetchAccountOptions(ac.signal),
      (err) => err.name === 'AbortError',
    )
  })
})

describe('v3 VirtualList & ChannelPicker math', () => {
  it('computes accurate virtual window for 5,000+ conversations', () => {
    const start = computeVirtualWindow({ totalCount: 5500, rowHeight: 56, viewportHeight: 400, scrollTop: 0, overscan: 4 })
    assert.equal(start.startIndex, 0)
    assert.equal(start.offsetTop, 0)
    assert.equal(start.totalHeight, 5500 * 56)
    assert.ok(start.visibleCount <= 16)

    const mid = computeVirtualWindow({ totalCount: 5500, rowHeight: 56, viewportHeight: 400, scrollTop: 56 * 2500, overscan: 5 })
    assert.equal(mid.startIndex, 2495)
    assert.equal(mid.offsetTop, 2495 * 56)
    assert.ok(mid.endIndex > 2500 && mid.endIndex <= 2520)

    const end = computeVirtualWindow({ totalCount: 5500, rowHeight: 56, viewportHeight: 400, scrollTop: 9999999, overscan: 4 })
    assert.equal(end.endIndex, 5500)
    assert.ok(end.startIndex < 5500)

    const empty = computeVirtualWindow({ totalCount: 0, rowHeight: 56, viewportHeight: 400, scrollTop: 0 })
    assert.equal(empty.totalHeight, 0)
    assert.equal(empty.visibleCount, 0)
  })

  it('filters channels by type and search query', () => {
    const channels = [
      { channelType: 1, channelId: 'u1', name: 'Alice', source: 'local' },
      { channelType: 2, channelId: 'g1', name: 'Core Team', source: 'live' },
      { channelType: 5, channelId: 'g1____123', name: 'Release Thread', groupId: 'g1', groupName: 'Core Team', source: 'live' },
    ]
    assert.equal(filterChannels(channels, 'all', '').length, 3)
    assert.equal(filterChannels(channels, 'group', '').length, 1)
    assert.equal(filterChannels(channels, 'topic', '').length, 1)
    assert.equal(filterChannels(channels, 'dm', '').length, 1)
    assert.equal(filterChannels(channels, 'all', 'core team').length, 2)
    assert.equal(filterChannels(channels, 'topic', 'release').length, 1)
    assert.equal(filterChannels(channels, 'group', 'alice').length, 0)
  })
})

describe('v3 native WorkspaceBrowser tree projection', () => {
  const labels = {
    dm: '私聊',
    group: '群聊',
    topic: '子区',
    mainArea: '主群聊',
    otherTopics: '其他子区',
    botFallback: 'Bot',
  }

  it('projects single-bot DM, plain group, group with topics (main before topic), and orphan topic', () => {
    const rows = [
      { id: 's-dm', accountId: 'a1', accountLabel: 'Alpha', type: 1, address: 'u1', name: 'Alice', historical: false, updatedAt: 1000 },
      { id: 's-g-solo', accountId: 'a1', accountLabel: 'Alpha', type: 2, address: 'g-solo', name: 'Solo Group', historical: false, updatedAt: 2000 },
      { id: 's-topic', accountId: 'a1', accountLabel: 'Alpha', type: 5, address: 'g-mix____t1', groupId: 'g-mix', groupName: 'Mix Group', name: 'Release', historical: false, updatedAt: 3000 },
      { id: 's-g-mix', accountId: 'a1', accountLabel: 'Alpha', type: 2, address: 'g-mix', groupName: 'Mix Group', name: 'Mix Group', historical: false, updatedAt: 4000 },
      { id: 's-orphan', accountId: 'a1', accountLabel: 'Alpha', type: 5, address: 'orphan-no-sep', name: 'Loose Topic', historical: false, updatedAt: 5000 },
    ]
    const sessionById = Object.fromEntries(rows.map((r) => [r.id, { updatedAt: r.updatedAt }]))
    const { items, defaultExpansion } = projectOctoWorkspaces(rows, sessionById, {
      multiBot: false,
      labels,
      archivedOnly: false,
    })

    const byPath = new Map(items.map((f) => [f.path, f]))
    assert.deepEqual(byPath.get(`${OCTO_PATH_PREFIX}dm`)?.sessionIds, ['s-dm'])
    assert.equal(byPath.get(`${OCTO_PATH_PREFIX}dm`)?.title, '私聊')

    // Plain group without topics must NOT create a redundant /main subfolder.
    assert.deepEqual(byPath.get(`${OCTO_PATH_PREFIX}groups/group%3Ag-solo`)?.sessionIds, ['s-g-solo'])
    assert.equal(byPath.has(`${OCTO_PATH_PREFIX}groups/group%3Ag-solo/main`), false)

    // Group with topics creates /main and /topic:... and orders /main before /topic:...
    const mainPath = `${OCTO_PATH_PREFIX}groups/group%3Ag-mix/main`
    const topicPath = `${OCTO_PATH_PREFIX}groups/group%3Ag-mix/topic%3Ag-mix____t1`
    assert.deepEqual(byPath.get(mainPath)?.sessionIds, ['s-g-mix'])
    assert.deepEqual(byPath.get(topicPath)?.sessionIds, ['s-topic'])
    const mainIdx = items.findIndex((f) => f.path === mainPath)
    const topicIdx = items.findIndex((f) => f.path === topicPath)
    assert.ok(mainIdx >= 0 && topicIdx > mainIdx, 'main folder must precede topic sibling')

    // Orphan topic lands under groups/unknown.
    assert.deepEqual(byPath.get(`${OCTO_PATH_PREFIX}groups/unknown`)?.sessionIds, ['s-orphan'])

    // Every generated folder ID starts with OCTO_FOLDER_PREFIX and defaults to expanded.
    for (const item of items) {
      assert.equal(isSyntheticOctoWorkspace(item.workspaceId), true)
      assert.ok(item.workspaceId.startsWith(OCTO_FOLDER_PREFIX))
      assert.equal(defaultExpansion[item.workspaceId], true)
    }
    assert.equal(isSyntheticOctoWorkspace('ws-real-1'), false)
  })

  it('nests folders under bot:<accountId> in multi-bot mode and flattens archivedOnly', () => {
    const rows = [
      { id: 's1', accountId: 'bot-a', accountLabel: 'Alpha', type: 1, address: 'u1', historical: false, updatedAt: 1000 },
      { id: 's2', accountId: 'bot-b', accountLabel: 'Beta', type: 5, address: 'g1____t1', groupId: 'g1', groupName: 'Team', name: 'Topic 1', historical: false, updatedAt: 2000 },
    ]
    const sessionById = { s1: { updatedAt: 1000 }, s2: { updatedAt: 2000 } }
    const multi = projectOctoWorkspaces(rows, sessionById, { multiBot: true, labels, archivedOnly: false })
    assert.ok(multi.items.some((f) => f.path === `${OCTO_PATH_PREFIX}bot%3Abot-a` && f.title === 'Alpha'))
    assert.ok(multi.items.some((f) => f.path === `${OCTO_PATH_PREFIX}bot%3Abot-b/groups/group%3Ag1/topic%3Ag1____t1` && f.sessionIds.includes('s2')))

    const archived = projectOctoWorkspaces(rows, sessionById, {
      multiBot: true,
      labels,
      archivedOnly: true,
      archivedIds: ['s2'],
    })
    assert.equal(archived.items.length, 1)
    assert.equal(archived.items[0].title, 'Beta / 群聊 / Team / Topic 1')
    assert.deepEqual(archived.items[0].sessionIds, ['s2'])
  })

  it('preserves referential identity in filterSessionList and filterTaskWorkspaces when unchanged', () => {
    const rawSessions = { ids: ['a', 'b'], byId: { a: { id: 'a' }, b: { id: 'b' } } }
    assert.equal(filterSessionList(rawSessions, () => true), rawSessions)
    const filtered = filterSessionList(rawSessions, (id) => id === 'b')
    assert.deepEqual(filtered.ids, ['b'])
    assert.deepEqual(Object.keys(filtered.byId), ['b'])

    const rawWs = {
      items: [
        { workspaceId: 'empty', sessionIds: [] },
        { workspaceId: 'local', sessionIds: ['l1'] },
        { workspaceId: 'mixed', sessionIds: ['l1', 'o1'] },
        { workspaceId: 'octo-only', sessionIds: ['o1', 'o2'] },
      ],
    }
    assert.equal(filterTaskWorkspaces(rawWs, () => false), rawWs)
    const wsFiltered = filterTaskWorkspaces(rawWs, (id) => id.startsWith('o'))
    assert.deepEqual(wsFiltered.items.map((w) => w.workspaceId), ['empty', 'local', 'mixed'])
  })
})

describe('v3 web bundle & static hygiene', () => {
  it('builds dist/client/entry.js (<30 KB, ModuleLoader wrapped, no react) and studio.{js,css}', () => {
    execFileSync(process.execPath, [resolve(root, 'scripts/build-v3.mjs')], { cwd: root, stdio: 'pipe' })
    const entryPath = resolve(root, 'dist/client/entry.js')
    const studioJsPath = resolve(root, 'dist/client/studio.js')
    const studioCssPath = resolve(root, 'dist/client/studio.css')

    assert.equal(existsSync(entryPath), true)
    assert.equal(existsSync(studioJsPath), true)
    assert.equal(existsSync(studioCssPath), true)

    const entrySize = statSync(entryPath).size
    const entrySrc = readFileSync(entryPath, 'utf8')
    const studioSrc = readFileSync(studioJsPath, 'utf8')
    const studioCss = readFileSync(studioCssPath, 'utf8')

    assert.ok(entrySize < 30 * 1024, `entry.js must be <30 KB, got ${entrySize} bytes`)
    assert.match(entrySrc, /^window\.__ModuleLoader__\.load\(\{id:'dsh-channel-octo'/)
    assert.ok(entrySrc.includes('__dshNativeTabs'), 'entry.js must expose cooperative __dshNativeTabs')
    assert.ok(entrySrc.includes('data-octo-sidebar-tab'), 'entry.js must include OctoSidebarTab')
    assert.ok(entrySrc.includes('octo-channel:/'), 'entry.js must include virtual octo-channel:/ tree paths')
    assert.ok(entrySrc.includes('dsh-octo:'), 'entry.js must include dsh-octo: synthetic workspace guard')
    assert.match(entrySrc, /require\(["']react["']\)/)
    assert.equal(entrySrc.includes('react.production.min'), false)
    assert.equal(entrySrc.includes('MutationObserver'), false)
    assert.equal(entrySrc.includes('StandaloneSidebar'), false)
    assert.equal(entrySrc.includes('requestRejection'), false)

    assert.match(studioSrc, /^export function __loadStudio\(require\)\{/)
    assert.ok(studioSrc.includes('保存为停用'), 'built Studio should serve its localized text directly as UTF-8')
    assert.equal(studioSrc.includes('\uFFFD'), false, 'built Studio text must decode without replacement characters')
    assert.doesNotMatch(studioSrc, /from\s*["']react["']/)
    assert.match(studioSrc, /require\(["']react["']\)/)
    assert.equal(studioSrc.includes('react.production.min'), false)
    assert.ok(studioCss.includes('--dsw-alias-'), 'studio.css must map to DSH --dsw-alias-* tokens')
  })

  it('contains zero Node built-ins or MutationObserver across src/web', () => {
    const walk = (dir) => {
      const out = []
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) out.push(...walk(full))
        else if (entry.isFile() && /\.(ts|tsx|css)$/.test(entry.name)) out.push(full)
      }
      return out
    }
    for (const file of walk(resolve(root, 'src/web'))) {
      const text = readFileSync(file, 'utf8')
      assert.equal(/['"]node:/.test(text), false, `${file} must not import node: built-in`)
      assert.equal(/\bMutationObserver\b/.test(text), false, `${file} must not use MutationObserver`)
      assert.equal(/\bStandaloneSidebar\b/.test(text), false, `${file} must not hijack StandaloneSidebar`)
      assert.equal(/\brequestRejection\b/.test(text), false, `${file} must not use 0.2.x requestRejection`)
    }
  })
})
