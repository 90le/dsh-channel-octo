import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CONTEXT_PRIORITY,
  budgetContext,
  buildTurnSnapshot,
} from '../src/context-budget.js'

test('CONTEXT_PRIORITY defines rules > currentQuote > soul > groupHistory > attachmentPreview', () => {
  assert.deepEqual(CONTEXT_PRIORITY, [
    'rules',
    'currentQuote',
    'soul',
    'groupHistory',
    'attachmentPreview',
  ])
  assert.equal(Object.isFrozen(CONTEXT_PRIORITY), true)
})

test('budgetContext allocates budget strictly by priority and drops lower sections when exhausted', () => {
  const result = budgetContext(
    {
      rules: 'R'.repeat(30),
      currentQuote: 'Q'.repeat(30),
      soul: 'S'.repeat(30),
      groupHistory: 'H'.repeat(30),
      attachmentPreview: 'A'.repeat(30),
    },
    { maxChars: 80, maxBytes: 80 },
  )

  assert.equal(result.sections.rules, 'R'.repeat(30))
  assert.equal(result.sections.currentQuote, 'Q'.repeat(30))
  assert.equal(result.sections.soul.length, 18)
  assert.equal(Buffer.byteLength(result.sections.soul, 'utf8'), 20)
  assert.ok(result.sections.soul.includes('truncated'))
  assert.equal(result.sections.groupHistory, '')
  assert.equal(result.sections.attachmentPreview, '')
  assert.deepEqual(result.truncated, ['soul'])
  assert.deepEqual(result.dropped, ['groupHistory', 'attachmentPreview'])
  assert.ok(result.usedChars <= 80)
  assert.ok(result.usedBytes <= 80)
})

test('budgetContext enforces UTF-8 byte limits without splitting multi-byte characters', () => {
  const result = budgetContext(
    { rules: '你好世界测试内容非常长的一段文本' },
    { maxChars: 1000, maxBytes: 24 },
  )
  assert.ok(Buffer.byteLength(result.sections.rules, 'utf8') <= 24)
  assert.deepEqual(result.truncated, ['rules'])
  assert.equal(result.sections.rules.includes('\uFFFD'), false)
})

test('budgetContext honors per-section limits', () => {
  const result = budgetContext(
    {
      rules: 'R'.repeat(100),
      currentQuote: 'Q'.repeat(100),
    },
    {
      maxChars: 500,
      maxBytes: 500,
      limits: {
        rules: { maxChars: 40 },
        currentQuote: { maxChars: 30 },
      },
    },
  )
  assert.ok(result.sections.rules.length <= 40)
  assert.ok(result.sections.currentQuote.length <= 30)
  assert.deepEqual(result.truncated, ['rules', 'currentQuote'])
  assert.deepEqual(result.dropped, [])
})

test('buildTurnSnapshot returns a deeply frozen structured snapshot', () => {
  const meta = { tags: ['a', 'b'], nested: { ok: true } }
  const snapshot = buildTurnSnapshot(
    {
      createdAt: 1700000000000,
      turnId: 'turn-1',
      channelId: 'ch-1',
      channelType: 2,
      senderId: 'u-1',
      rules: 'always be helpful',
      currentQuote: 'hi',
      metadata: meta,
    },
    { maxChars: 200, maxBytes: 200 },
  )

  assert.equal(Object.isFrozen(snapshot), true)
  assert.equal(Object.isFrozen(snapshot.sections), true)
  assert.equal(Object.isFrozen(snapshot.budget), true)
  assert.equal(Object.isFrozen(snapshot.budget.truncated), true)
  assert.equal(Object.isFrozen(snapshot.budget.dropped), true)
  assert.equal(Object.isFrozen(snapshot.metadata), true)
  assert.equal(Object.isFrozen(snapshot.metadata.tags), true)
  assert.equal(Object.isFrozen(snapshot.metadata.nested), true)

  // Mutating original metadata does not affect snapshot.
  meta.tags.push('c')
  assert.deepEqual(snapshot.metadata.tags, ['a', 'b'])

  assert.throws(() => { snapshot.turnId = 'mutated' }, TypeError)
  assert.throws(() => { snapshot.sections.rules = 'mutated' }, TypeError)
  assert.throws(() => { snapshot.budget.truncated.push('x') }, TypeError)
})
