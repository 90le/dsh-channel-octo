import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ACCOUNT_STATES,
  AccountFSM,
  CONTEXT_PRIORITY,
  DshTurnFSM,
  JOB_STATES,
  JobFSM,
  PROGRESS_LABELS,
  ProgressFrameDeduper,
  REDACTED,
  SAFE_COMMANDS,
  SLASH_COMMAND_SPECS,
  TERMINAL_JOB_STATES,
  TERMINAL_TURN_STATES,
  WafFallbackState,
  boundedMarkdown,
  budgetCardBytes,
  budgetContext,
  buildAdaptiveCard,
  buildReceiptCardFrame,
  buildRichTextPayload,
  buildTurnSnapshot,
  canRequeueJob,
  channelSequence,
  clampHostPermissions,
  clampToolScope,
  composeRichMediaPlan,
  conversationKey,
  createInteractiveCard,
  decimalId,
  deepFreeze,
  escapeCardMarkdown,
  finalMentions,
  frameFingerprint,
  hasMarkdown,
  isOfficialBusiness403,
  isWafBlockSignal,
  normalizeDisplayCard,
  normalizeImControls,
  parseCardAction,
  parseRouteKey,
  parseSafeCommand,
  permitsRoute,
  progressToolLabel,
  redactSecrets,
  renderDisplayCard,
  renderProgressFrame,
  resolveCardAction,
  resolveCardMode,
  resolveChannelConfig,
  routeKey,
  ruleScope,
  supportsInteractiveProfile,
  textSegments,
  unwrapOctoCardReply,
  utf8ByteLength,
  validBotIdentity,
  validToken,
  validateChannelOverride,
  validateChannelOverrides,
} from '../src/core/index.ts'

test('primitives: decimalId, channelSequence, routeKey, ruleScope, permitsRoute, identity & tokens', () => {
  assert.equal(decimalId('1'), '1')
  assert.equal(decimalId(42), '42')
  assert.equal(decimalId('9223372036854775807'), '9223372036854775807')
  assert.equal(decimalId('9223372036854775808'), undefined)
  assert.equal(decimalId('0'), undefined)
  assert.equal(decimalId('-1'), undefined)
  assert.equal(decimalId('01'), undefined)

  assert.equal(channelSequence(1), 1)
  assert.equal(channelSequence(0xffffffff), 0xffffffff)
  assert.equal(channelSequence(0), undefined)
  assert.equal(channelSequence(0x100000000), undefined)

  const g = 'a'.repeat(32)
  const t = `${g}____123456789012345`
  assert.equal(routeKey(2, g), `2:${g}`)
  assert.deepEqual(parseRouteKey(`2:${g}`), { channelType: 2, channelId: g })
  assert.equal(parseRouteKey('9:abc'), undefined)
  assert.equal(conversationKey(1, 'alice'), 'alice')
  assert.equal(conversationKey(2, g), JSON.stringify([2, g]))

  assert.deepEqual(ruleScope(2, g), { group: g })
  assert.equal(ruleScope(2, t), undefined)
  assert.deepEqual(ruleScope(5, t), { group: g, thread: '123456789012345' })

  const userCfg = {
    botUid: 'bot_1',
    botKind: 'user',
    senderPolicy: 'allowlist',
    allowed: new Set(['alice']),
    channelPolicy: 'allowlist',
    groups: new Set([g]),
    threads: new Set([t]),
  }
  assert.equal(permitsRoute(userCfg, 'alice', 1, 'alice'), true)
  assert.equal(permitsRoute(userCfg, 'alice', 1, 'bob'), false)
  assert.equal(permitsRoute(userCfg, 'bot_1', 1, 'bot_1'), false)
  assert.equal(permitsRoute(userCfg, 'mallory', 1, 'mallory'), false)
  assert.equal(permitsRoute(userCfg, 'alice', 2, g), true)
  assert.equal(permitsRoute(userCfg, 'alice', 5, t), true)
  assert.equal(permitsRoute({ ...userCfg, botKind: 'app' }, 'alice', 2, g), false)
  assert.equal(permitsRoute({ ...userCfg, botKind: 'app' }, 'alice', 1, 'alice'), true)

  assert.equal(validToken('bf_secret_token_1234', 'user'), true)
  assert.equal(validToken('bf_secret_token_1234', 'app'), false)
  assert.equal(validToken('app_secret_token_1234', 'app'), true)
  assert.equal(validToken('invalid_token'), false)

  assert.equal(validBotIdentity({ botUid: 'app_demo_bot', spaceId: 'sp1', botKind: 'app' }), true)
  assert.equal(validBotIdentity({ botUid: 'user_bot_1', spaceId: 'sp1', botKind: 'app' }), false)
  assert.equal(validBotIdentity({ botUid: 'user_bot_1', spaceId: null, botKind: 'user' }), true)
  assert.equal(validBotIdentity({ botUid: 'app_demo_bot', spaceId: 'sp1', botKind: 'user' }), false)
})

test('FSMs: AccountFSM, JobFSM, DshTurnFSM transition tables & invariants', () => {
  assert.equal(ACCOUNT_STATES.length, 7)
  const acc = new AccountFSM('disabled')
  assert.equal(acc.can('enable'), true)
  assert.equal(acc.can('connected'), false)
  assert.equal(acc.send('enable'), 'starting')
  assert.equal(acc.send('connected'), 'online')
  assert.equal(acc.isRunning(), true)
  assert.equal(acc.send('disconnected'), 'reconnecting')
  assert.equal(acc.send('credentials_missing'), 'waiting_credentials')
  assert.equal(acc.send('credentials_restored'), 'starting')
  assert.equal(acc.send('fatal_error'), 'faulted')
  assert.equal(acc.trySend('connected').ok, false)
  assert.equal(acc.send('stop'), 'disabled')
  assert.ok(acc.history.length >= 6)

  assert.equal(JOB_STATES.length, 8)
  const job = new JobFSM('queued')
  assert.equal(job.send('start'), 'running')
  assert.equal(job.send('complete'), 'ready')
  assert.equal(job.send('begin_send'), 'sending')
  assert.equal(job.send('delivered'), 'sent')
  assert.equal(job.isTerminal(), true)
  for (const s of TERMINAL_JOB_STATES) {
    assert.equal(new JobFSM(s).trySend('start').ok, false)
  }

  assert.equal(canRequeueJob({ state: 'review', attempts: 0, resultId: null, issue: 'interrupted_queued', input: 'hi' }), true)
  assert.equal(canRequeueJob({ state: 'review', attempts: 1, resultId: null, issue: 'interrupted_queued', input: 'hi' }), false)
  assert.equal(canRequeueJob({ state: 'review', attempts: 0, resultId: '123', issue: 'interrupted_queued', input: 'hi' }), false)
  assert.equal(canRequeueJob({ state: 'review', attempts: 0, resultId: null, issue: 'interrupted_sending', input: 'hi' }), false)

  const turn = new DshTurnFSM('acquiring')
  assert.equal(turn.send('claim'), 'claimed')
  assert.equal(turn.send('stream'), 'streaming')
  assert.equal(turn.send('wait_user'), 'waiting_user')
  assert.equal(turn.canCommit(), false)
  assert.equal(turn.send('resume_user'), 'streaming')
  assert.equal(turn.send('await_subagents'), 'awaiting_subagents')
  assert.equal(turn.send('subagents_done'), 'streaming')
  assert.equal(turn.send('contaminate'), 'contaminated')
  assert.equal(turn.isContaminated(), true)
  assert.equal(turn.canCommit(), false)
  assert.equal(turn.trySend('commit').ok, false)
  for (const s of TERMINAL_TURN_STATES) {
    assert.equal(new DshTurnFSM(s).isTerminal(), true)
  }
})

test('cards: AST builder, UTF-8 budget, Markdown escaper, SHA-256 dedup, WAF 403 fallback, progress & display', () => {
  assert.equal(utf8ByteLength('你好'), 6)
  assert.equal(escapeCardMarkdown('[a](b) *c* _d_ `e` ~f~'), '\\[a\\](b) \\*c\\* \\_d\\_ \\`e\\` \\~f\\~')
  const card = buildAdaptiveCard({ version: '2.0', body: [], plain: 'ok' })
  assert.equal(card.card.version, '2.0')
  assert.equal(budgetCardBytes(card, 10).ok, false)
  assert.equal(budgetCardBytes(card, 1024).ok, true)

  // Key order independence for SHA-256 frame fingerprint.
  assert.equal(frameFingerprint({ a: 1, b: 2 }), frameFingerprint({ b: 2, a: 1 }))

  // WAF 403 fallback state machine: official JSON 403 and bare/JSON 403s NEVER fall back.
  const waf = new WafFallbackState('compact')
  assert.equal(isOfficialBusiness403({ status: 403, officialCode: 'err.server.bot_api.not_group_member' }), true)
  assert.equal(isWafBlockSignal({ status: 403, officialCode: 'err.server.bot_api.not_group_member' }), false)
  assert.equal(isWafBlockSignal({ status: 403 }), false)
  assert.equal(isWafBlockSignal({ status: 403, contentType: 'application/json' }), false)
  assert.equal(isWafBlockSignal({ status: 403, contentType: 'application/json; charset=utf-8' }), false)
  assert.equal(isWafBlockSignal({ status: 403, contentType: 'text/html; charset=utf-8' }), true)
  assert.equal(isWafBlockSignal({ status: 403, contentType: 'application/xhtml+xml' }), true)
  assert.equal(isWafBlockSignal({ status: 403, wafBlocked: true }), true)
  assert.equal(isWafBlockSignal({ status: 403, wafBlocked: true, officialCode: 'err.shared.auth.forbidden' }), false)

  const officialRes = waf.recordError({ status: 403, officialCode: 'err.server.bot_api.not_group_member' })
  assert.equal(officialRes.fellBack, false)
  assert.equal(officialRes.reason, 'official_business_403')
  const bare403Res = waf.recordError({ status: 403 })
  assert.equal(bare403Res.fellBack, false)
  assert.equal(bare403Res.reason, 'ignored')
  const json403Res = waf.recordError({ status: 403, contentType: 'application/json' })
  assert.equal(json403Res.fellBack, false)
  assert.equal(json403Res.reason, 'ignored')
  assert.deepEqual(waf.getHealth(), { profile: 'compact', wafBlockedCount: 0, lastWafAt: null })

  const d1 = waf.recordError({ status: 403, contentType: 'text/html; charset=utf-8' }, 1_700_000_000_000)
  assert.equal(d1.fellBack, true)
  assert.equal(d1.profile, 'display')
  assert.equal(waf.canSendCard(), true)

  const d2 = waf.recordError({ status: 403, wafBlocked: true }, 1_700_000_005_000)
  assert.equal(d2.fellBack, true)
  assert.equal(d2.profile, 'typing')
  assert.equal(waf.canSendCard(), false)
  const health = waf.getHealth()
  assert.equal(health.profile, 'typing')
  assert.equal(health.wafBlockedCount, 2)
  assert.equal(health.lastWafAt, new Date(1_700_000_005_000).toISOString())

  // Concise running label and frame dedup.
  assert.equal(PROGRESS_LABELS.running, '正在处理')
  const deduper = new ProgressFrameDeduper()
  const f1 = renderProgressFrame({ mode: 'compact', reasoningId: 'r1', phase: 'running', seconds: 1 })
  const f2 = renderProgressFrame({ mode: 'compact', reasoningId: 'r1', phase: 'running', seconds: 1 })
  const f3 = renderProgressFrame({ mode: 'compact', reasoningId: 'r1', phase: 'running', seconds: 2 })
  assert.equal(deduper.evaluate(f1).changed, true)
  assert.equal(deduper.evaluate(f2).changed, false)
  assert.equal(deduper.evaluate(f3).changed, true)
  assert.ok(f1.plain.includes('正在处理'))

  // Card profile mode detection.
  assert.equal(resolveCardMode({
    enabled: true,
    card_version: '1.5',
    profiles: ['octo/v1'],
    actions: ['Action.ToggleVisibility'],
    elements: ['TextBlock', 'Container', 'ColumnSet', 'Image'],
    config: { card_enabled: true, display_enabled: true },
  }), 'compact')

  // Display card security & rendering.
  const norm = normalizeDisplayCard({
    title: 'Status',
    blocks: [
      { type: 'facts', items: [{ label: 'State', value: 'Online' }] },
      { type: 'link', text: 'Docs', url: 'https://example.com/docs' },
    ],
  })
  const rendered = renderDisplayCard(norm, {
    enabled: true,
    card_version: '1.5',
    profiles: ['octo/v1'],
    elements: ['TextBlock', 'FactSet', 'ActionSet'],
    actions: ['Action.OpenUrl'],
    config: { card_enabled: true, display_enabled: true },
  })
  assert.equal(rendered.frame.card.version, '1.5')
  assert.throws(() => normalizeDisplayCard({ blocks: [{ type: 'text', text: 'leak bf_abcdefghijklmnop' }] }), /display_card_sensitive_content/)
  assert.throws(() => normalizeDisplayCard({ blocks: [{ type: 'link', text: 'Bad', url: 'http://127.0.0.1/x' }] }), /display_card_unsafe_link/)
})

test('policy: overrides privilege clamp, 8 safe slash commands, clean /new, context budget & deepFreeze', () => {
  assert.equal(clampToolScope('admitted', 'owner'), 'owner')
  assert.equal(clampToolScope('private', 'admitted'), 'private')
  assert.deepEqual(clampHostPermissions(['read', 'shell', 'write'], ['read', 'write']), ['read', 'write'])

  assert.throws(() => validateChannelOverride({ permission: 'full' }), /channel_override_privilege_escalation/)
  assert.throws(() => validateChannelOverride({ hostPermissions: ['shell'] }), /channel_override_privilege_escalation/)
  assert.throws(() => validateChannelOverride({ toolScope: 'admitted' }), /channel_override_privilege_escalation/)
  assert.throws(() => validateChannelOverride({ provider: 'openai' }), /invalid_channel_override/)
  const valid = validateChannelOverrides({ grp_1: { provider: 'openai', model: 'gpt-4o', soul: 'concise' } })
  assert.equal(valid.grp_1.model, 'gpt-4o')

  const resolved = resolveChannelConfig(
    { provider: 'anthropic', model: 'claude', toolScope: 'owner', permission: 'safe', hostPermissions: ['read'], channelOverrides: { grp_1: { toolScope: 'admitted', hostPermissions: ['read', 'shell'], model: 'gpt-4o', provider: 'openai' } } },
    'grp_1',
  )
  assert.equal(resolved.toolScope, 'owner')
  assert.equal(resolved.permission, 'safe')
  assert.deepEqual(resolved.hostPermissions, ['read'])
  assert.equal(resolved.model, 'gpt-4o')
  assert.equal(resolved.overridden, true)

  // 8 safe slash commands, clean /new (no handoff summary), POSIX paths pass through.
  assert.deepEqual(SAFE_COMMANDS, ['help', 'status', 'new', 'stop', 'compact', 'rules', 'tools', 'model'])
  assert.equal(SLASH_COMMAND_SPECS.new.cleanSessionReset, true)
  assert.equal(SLASH_COMMAND_SPECS.new.handoffSummary, false)

  const dmControls = normalizeImControls({ dmCommands: 'safe', groupCommands: 'safe' })
  const dmRoute = { routeAllowed: true, actorApproved: true, channelType: 1 }
  assert.deepEqual(parseSafeCommand('/new', dmControls, dmRoute), { kind: 'command', command: 'new' })
  assert.deepEqual(parseSafeCommand('/model openai/gpt-4o', dmControls, dmRoute), { kind: 'command', command: 'model', arg: 'openai/gpt-4o' })
  assert.deepEqual(parseSafeCommand('/usr/local/bin/node', dmControls, dmRoute), { kind: 'text' })
  assert.deepEqual(parseSafeCommand('/home/user/project/file.ts', dmControls, dmRoute), { kind: 'text' })
  assert.deepEqual(parseSafeCommand('/123', dmControls, dmRoute), { kind: 'text' })
  assert.deepEqual(parseSafeCommand('/foo', dmControls, dmRoute), { kind: 'text' })
  assert.deepEqual(parseSafeCommand('/webhook list', dmControls, dmRoute), { kind: 'blocked' })
  assert.deepEqual(parseSafeCommand('/help', dmControls, { ...dmRoute, hasAttachments: true }), { kind: 'blocked' })

  const groupRoute = {
    routeAllowed: true,
    actorApproved: true,
    channelType: 2,
    isBotOwner: true,
    botUid: 'bot_1',
    mention: { uids: ['bot_1'] },
  }
  assert.deepEqual(parseSafeCommand('@[bot_1:MyBot] /status', dmControls, groupRoute), { kind: 'command', command: 'status' })
  assert.deepEqual(parseSafeCommand('@[bot_1:MyBot] /123', dmControls, groupRoute), { kind: 'text' })
  assert.deepEqual(parseSafeCommand('@[bot_1:MyBot] /foo', dmControls, groupRoute), { kind: 'text' })
  assert.deepEqual(parseSafeCommand('@[other:Other] /status', dmControls, groupRoute), { kind: 'blocked' })

  // Context budget priority & deep freeze.
  assert.deepEqual(CONTEXT_PRIORITY, ['rules', 'currentQuote', 'soul', 'groupHistory', 'attachmentPreview'])
  const budgeted = budgetContext(
    {
      rules: 'RULES',
      currentQuote: 'QUOTE',
      soul: 'SOUL',
      groupHistory: 'H'.repeat(200),
      attachmentPreview: 'ATTACH',
    },
    { maxChars: 60, maxBytes: 120 },
  )
  assert.equal(budgeted.sections.rules, 'RULES')
  assert.equal(budgeted.sections.currentQuote, 'QUOTE')
  assert.equal(budgeted.sections.soul, 'SOUL')
  assert.ok(budgeted.truncated.includes('groupHistory'))
  assert.ok(budgeted.dropped.includes('attachmentPreview'))

  const snap = buildTurnSnapshot({ turnId: 't1', rules: 'R', metadata: { nested: { a: 1 } } })
  assert.equal(Object.isFrozen(snap), true)
  assert.equal(Object.isFrozen(snap.sections), true)
  assert.equal(Object.isFrozen(snap.budget), true)
  assert.equal(Object.isFrozen(snap.metadata.nested), true)
  assert.equal(Object.isFrozen(deepFreeze({ x: [1, 2] }).x), true)
})

test('text: markdown, rich-media (type 14), and secret redaction', () => {
  assert.equal(hasMarkdown('plain text only'), false)
  assert.equal(hasMarkdown('**bold** text'), true)
  assert.equal(hasMarkdown('| a | b |\n| - | - |'), true)

  const long = Array.from({ length: 20 }, (_, i) => `Paragraph ${i} with enough content.`).join('\n\n')
  const segs = textSegments(long, 120)
  assert.ok(segs.length > 1)
  const bounded = boundedMarkdown(long, 120)
  assert.ok(bounded.includes('DSH 会话'))

  const mentions = finalMentions('hi @[u1:Alice] and `code @[u2:Bob]`', [{ uid: 'u1', name: 'Alice Chen' }])
  assert.equal(mentions.text, 'hi @Alice Chen and `code @[u2:Bob]`')
  assert.deepEqual(mentions.mention.uids, ['u1'])

  const plan = composeRichMediaPlan('Caption text', [
    { name: 'a.png', mime: 'image/png' },
    { name: 'b.jpg', mime: 'image/jpeg' },
    { name: 'report.pdf', mime: 'application/pdf' },
  ])
  assert.equal(plan.mode, 'richtext')
  assert.equal(plan.images.length, 2)
  assert.equal(plan.files.length, 1)

  const payload = buildRichTextPayload('Gallery', [
    { url: 'https://example.com/1.png', width: 100, height: 100 },
    { url: 'https://example.com/2.png', width: 200, height: 200 },
  ])
  assert.equal(payload.type, 14)
  assert.equal(payload.content.length, 3)

  const redacted = redactSecrets({
    token: 'bf_super_secret_token_123456',
    nested: {
      note: 'auth Header Bearer eyJhbGciOiJIUzI1NiJ9.abcdef and app_another_secret_token_99',
      apiKey: 'sk-1234567890abcdef',
    },
  })
  assert.equal(redacted.token, REDACTED)
  assert.equal(redacted.nested.apiKey, REDACTED)
  assert.equal(redacted.nested.note.includes('bf_'), false)
  assert.equal(redacted.nested.note.includes('app_another'), false)
  assert.equal(redacted.nested.note.includes('eyJhbGci'), false)
})

test('progress cards: zero DSH wording and minimal/standard/detailed live dashboard rendering', () => {
  for (const label of Object.values(PROGRESS_LABELS)) {
    assert.equal(/DSH/i.test(label), false, `PROGRESS_LABELS must not contain DSH: ${label}`)
  }

  const base = {
    mode: 'compact',
    reasoningId: 'r-rich-1',
    phase: 'responding',
    seconds: 12,
    step: 2,
    thinkingSeconds: 4,
    thinkingChars: 1280,
    outputChars: 420,
    ttftMs: 715,
    calls: 2,
    files: 1,
    deliverableNames: ['report.pdf'],
    toolTimeline: [
      { toolName: 'read_file', target: 'turn-runner.ts', status: 'done', durationMs: 210 },
      { toolName: 'exec_command', target: 'npm test', status: 'active' },
    ],
    expansion: 'all',
  }

  const minimal = renderProgressFrame({ ...base, detailLevel: 'minimal' })
  const minJson = JSON.stringify(minimal)
  assert.equal(/DSH/i.test(minJson), false)
  assert.equal(minJson.includes('turn-runner.ts'), false)
  assert.equal(minJson.includes('实时动态'), false)

  const standard = renderProgressFrame({ ...base, detailLevel: 'standard' })
  const stdJson = JSON.stringify(standard)
  assert.equal(/DSH/i.test(stdJson), false)
  assert.ok(stdJson.includes('执行轨迹'))
  assert.ok(stdJson.includes('第 2 步'))
  assert.equal(stdJson.includes('深度思考：'), false)

  const detailed = renderProgressFrame({ ...base, detailLevel: 'detailed' })
  const detJson = JSON.stringify(detailed)
  assert.equal(/DSH/i.test(detJson), false)
  assert.ok(detJson.includes('实时动态'))
  assert.ok(detJson.includes('1,280 字符'))
  assert.ok(detJson.includes('420 字'))
  assert.ok(detJson.includes('首字 715ms'))
  assert.ok(detJson.includes('turn-runner.ts'))
  assert.ok(detJson.includes('210ms'))
  assert.ok(detJson.includes('report.pdf'))
  assert.ok(detJson.includes('工具执行'))
  assert.ok(detJson.includes('文件交付'))

  // Friendly Chinese tool labels for Octo channel tools
  assert.equal(progressToolLabel('octo_messages_send_target_file'), '向其他会话发送文件')
  assert.equal(progressToolLabel('octo_groups_members'), '查询群成员')
  assert.equal(progressToolLabel('octo_cards_registry_send'), '发送卡片')
})

test('unwrapOctoCardReply: unwraps accidental bare/fenced card JSON and leaves normal text/JSON alone', () => {
  const bare = unwrapOctoCardReply('{"title":"随机 MD 已发","text":"文件在下方。"}')
  assert.equal(bare.unwrapped, true)
  assert.equal(bare.title, '随机 MD 已发')
  assert.equal(bare.text, '**随机 MD 已发**\n\n文件在下方。')

  const fenced = unwrapOctoCardReply('```octo-card\n{"title":"摘要","text":"一切正常"}\n```')
  assert.equal(fenced.unwrapped, true)
  assert.equal(fenced.text, '**摘要**\n\n一切正常')

  const textOnly = unwrapOctoCardReply('{"text":"只有正文"}')
  assert.equal(textOnly.unwrapped, true)
  assert.equal(textOnly.text, '只有正文')

  const normalText = unwrapOctoCardReply('普通回复内容')
  assert.equal(normalText.unwrapped, false)
  assert.equal(normalText.text, '普通回复内容')

  const otherJson = unwrapOctoCardReply('{"id":123,"name":"api-response","text":"keep"}')
  assert.equal(otherJson.unwrapped, false)
  assert.equal(otherJson.text, '{"id":123,"name":"api-response","text":"keep"}')
})

test('interactive cards: hybrid choice+custom, strict approval, profile check, parseCardAction & resolveCardAction', () => {
  const { payload, nonce } = createInteractiveCard({
    title: '等待你的回答',
    text: '请选择方案或补充说明',
    actions: [{ id: 'answer', label: '提交回答' }, { id: 'skip', label: '跳过' }],
    inputs: [
      { kind: 'choice', id: 'selection', label: '选择一个或多个', multi: true, required: false, options: [{ title: '按草案', value: 'q1' }, { title: '只改公告', value: 'q2' }] },
      { kind: 'text', id: 'custom', label: '或自定义输入', placeholder: '输入补充说明…', required: false },
    ],
  })
  assert.equal(payload.profile, 'octo/interaction-v1')
  assert.equal(payload.card.body.filter((n) => n.type.startsWith('Input.')).length, 2)
  assert.equal(payload.card.actions[0].data.dsh_card_nonce, nonce)

  const validProfile = {
    enabled: true,
    card_version: '1.5',
    profiles: ['octo/v1', 'octo/interaction-v1'],
    config: { card_enabled: true, display_enabled: true, interaction_enabled: true },
    elements: ['TextBlock'],
    inputs: ['Input.ChoiceSet', 'Input.Text'],
    limits: { max_nodes: 20, max_payload_bytes: 12000, max_inputs_bytes: 8000 },
  }
  assert.equal(supportsInteractiveProfile(validProfile, payload), true)
  assert.equal(supportsInteractiveProfile({ ...validProfile, inputs: ['Input.ChoiceSet'] }, payload), false)
  assert.equal(supportsInteractiveProfile({ ...validProfile, config: { card_enabled: true, display_enabled: true, interaction_enabled: false } }, payload), false)

  const accountScope = JSON.stringify(['https://im.deepminer.com.cn/api', 'sp_1', 'bf_bot_1'])
  const binding = {
    accountScope,
    spaceId: 'sp_1',
    messageId: '999',
    route: { channel_id: 'u1', channel_type: 1 },
    operatorUid: 'u1',
    cardNonce: nonce,
    actionIds: ['answer', 'skip'],
    choice: null,
    inputSpecs: [
      { kind: 'choice', id: 'selection', label: 'pick', multi: true, required: false, options: [{ title: '按草案', value: 'q1' }, { title: '只改公告', value: 'q2' }] },
      { kind: 'text', id: 'custom', label: 'custom', required: false },
    ],
    expiresAt: 10_000,
  }
  const ev = {
    event_id: '555',
    event_type: 'card_action',
    event_data: {
      message_id: '999',
      channel_id: 'u1',
      channel_type: 1,
      action_id: 'answer',
      operator_uid: 'u1',
      space_id: 'sp_1',
      inputs: { selection: 'q1,q2', custom: '追加一条规则' },
      data: { dsh_card_nonce: nonce },
    },
  }
  assert.ok(parseCardAction(ev))
  const resolved = resolveCardAction(ev, binding, { accountScope, botKind: 'user', spaceId: 'sp_1' }, 5_000)
  assert.deepEqual(resolved?.values, { selection: ['q1', 'q2'], custom: '追加一条规则' })
  // Wrong nonce, expired, wrong operator all fail closed
  assert.equal(resolveCardAction({ ...ev, event_data: { ...ev.event_data, data: { dsh_card_nonce: '0'.repeat(32) } } }, binding, { accountScope, botKind: 'user', spaceId: 'sp_1' }, 5_000), null)
  assert.equal(resolveCardAction(ev, binding, { accountScope, botKind: 'user', spaceId: 'sp_1' }, 10_001), null)
  assert.equal(resolveCardAction({ ...ev, event_data: { ...ev.event_data, operator_uid: 'u2', channel_id: 'u2' } }, binding, { accountScope, botKind: 'user', spaceId: 'sp_1' }, 5_000), null)

  // Receipt frame is a valid octo/v1 AdaptiveCard
  const receipt = buildReceiptCardFrame('提问回执', '已收到你的选择')
  assert.equal(receipt.profile, 'octo/v1')
  assert.equal(receipt.card.type, 'AdaptiveCard')
  assert.ok(receipt.plain.includes('提问回执'))
})
