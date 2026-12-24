import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createEcoResultCard, detectEcoDomain, safeHttpsUrl } from '../src/eco-cards.js'
import { buildHandoffSummary } from '../src/handoff-summary.js'
import { composeRichMediaPlan } from '../src/outbound-text.js'

test('eco-cards converts structured octo-cli results into safe redacted DISPLAY cards', () => {
  const secret = 'bf_SUPER_SECRET_TOKEN_999999'
  const docs = createEcoResultCard({
    doc_id: 'doc_123',
    title: `Q4 Roadmap ${secret}`,
    summary: 'Draft completed',
    version: '3',
    url: 'https://docs.example.com/d/123',
  })
  assert.equal(docs.domain, 'docs')
  assert.equal(docs.card.type, 17)
  assert.equal(docs.card.profile, 'octo/v1')
  assert.ok(docs.plain.includes('Q4 Roadmap'))
  assert.ok(!docs.plain.includes(secret))
  assert.ok(!JSON.stringify(docs.card).includes(secret))
  assert.equal(docs.url, 'https://docs.example.com/d/123')

  const loop = createEcoResultCard(JSON.stringify({
    data: { task_id: 'T-42', title: 'Fix login bug', status: 'in_progress', assignee: 'alice' },
  }))
  assert.equal(loop.domain, 'loop')
  assert.equal(loop.facts.some(f => f.value === 'in_progress'), true)

  assert.equal(detectEcoDomain({ file_id: 'f1' }), 'drive')
  assert.equal(detectEcoDomain({ html_doc_id: 'h1' }), 'html')
  assert.equal(detectEcoDomain({ message_id: 'm1', subject: 'Hello' }), 'mail')
  assert.equal(detectEcoDomain({ plugin_id: 'p1' }), 'marketplace')

  // Unsafe URLs must be stripped.
  assert.equal(safeHttpsUrl('http://insecure.example.com'), null)
  assert.equal(safeHttpsUrl('https://localhost:3080/secret'), null)
  assert.equal(safeHttpsUrl('https://user:pass@example.com'), null)
  assert.equal(safeHttpsUrl(`https://example.com/?token=${secret}`), null)

  // Non-eco input returns null.
  assert.equal(createEcoResultCard('plain text'), null)
  assert.equal(createEcoResultCard({}), null)
})

test('buildHandoffSummary enforces line/char caps and redacts secrets', () => {
  assert.deepEqual(buildHandoffSummary([]), { text: '', count: 0 })
  const secret = 'sk-1234567890abcdefghijklmnop'
  const turns = Array.from({ length: 8 }, (_, i) => ({
    input: `Question ${i} ${secret}`,
    reply: `Answer ${i}`,
  }))
  const res = buildHandoffSummary(turns, { maxLines: 5, maxChars: 600 })
  assert.equal(res.count, 5)
  assert.ok(res.text.includes('Question 7'))
  assert.ok(!res.text.includes('Question 0'))
  assert.ok(!res.text.includes(secret))
  assert.ok(res.text.includes('[REDACTED]'))
})

test('composeRichMediaPlan selects richtext when images accompany markdown prose', () => {
  assert.equal(composeRichMediaPlan('hello world', []).mode, 'text')
  const mixed = composeRichMediaPlan('# Report\nSee chart:', [
    { name: 'chart.png', mime: 'image/png' },
    { name: 'data.csv', mime: 'text/csv' },
  ])
  assert.equal(mixed.mode, 'richtext')
  assert.equal(mixed.images.length, 1)
  assert.equal(mixed.files.length, 1)

  const filesOnly = composeRichMediaPlan('attached', [{ name: 'notes.pdf', mime: 'application/pdf' }])
  assert.equal(filesOnly.mode, 'files')
})
