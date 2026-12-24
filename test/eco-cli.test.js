import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  OCTO_CLI_DOMAINS,
  detectOctoCli,
  generateEcoAgentsSnippet,
  generateEcoSkillSnippet,
} from '../src/eco-cli.js'

test('OCTO_CLI_DOMAINS covers all 7 ecosystem domains and is frozen', () => {
  assert.equal(Object.isFrozen(OCTO_CLI_DOMAINS), true)
  const ids = OCTO_CLI_DOMAINS.map(d => d.id)
  assert.deepEqual(ids, ['docs', 'drive', 'html', 'loop', 'mail', 'marketplace', 'messaging'])
})

test('detectOctoCli reports available version cleanly without leaking extra output or secrets', () => {
  let calledArgs = null
  const result = detectOctoCli({
    now: '2026-12-24T00:00:00.000Z',
    exec(cmd, args) {
      calledArgs = { cmd, args }
      return 'octo-cli 1.4.2-beta.1\nTOKEN=bf_super_secret_should_never_leak\n'
    },
  })
  assert.deepEqual(calledArgs, { cmd: 'octo-cli', args: ['--version'] })
  assert.equal(result.available, true)
  assert.equal(result.version, '1.4.2-beta.1')
  assert.equal(result.checkedAt, '2026-12-24T00:00:00.000Z')
  assert.equal(JSON.stringify(result).includes('bf_super_secret'), false)
  assert.equal(JSON.stringify(result).includes('TOKEN'), false)
})

test('detectOctoCli handles ENOENT, timeout, and generic probe errors gracefully', () => {
  const missing = detectOctoCli({
    exec() {
      const err = new Error('not found')
      err.code = 'ENOENT'
      throw err
    },
  })
  assert.equal(missing.available, false)
  assert.equal(missing.version, null)
  assert.equal(missing.reason, 'binary_not_found')

  const timedOut = detectOctoCli({
    exec() {
      const err = new Error('timeout')
      err.code = 'ETIMEDOUT'
      throw err
    },
  })
  assert.equal(timedOut.reason, 'probe_timeout')

  const failed = detectOctoCli({
    exec() {
      throw new Error('boom')
    },
  })
  assert.equal(failed.reason, 'probe_failed')
})

test('detectOctoCli rejects arbitrary commands outside the allowlist', () => {
  assert.throws(() => detectOctoCli({ command: 'sh' }), /invalid_octo_cli_command/)
  assert.throws(() => detectOctoCli({ command: 'octo-cli && whoami' }), /invalid_octo_cli_command/)
})

test('generateEcoAgentsSnippet and generateEcoSkillSnippet generate safe orchestration markdown', () => {
  const agents = generateEcoAgentsSnippet({
    available: true,
    version: '1.2.3',
    includeDomains: ['docs', 'drive'],
  })
  assert.match(agents, /Detected: `octo-cli` v1\.2\.3/)
  assert.match(agents, /\*\*Docs\*\*/)
  assert.match(agents, /\*\*Drive\*\*/)
  assert.doesNotMatch(agents, /\*\*Mail\*\*/)
  assert.match(agents, /Never inspect, print, copy, or pass raw tokens/)

  const skill = generateEcoSkillSnippet({ includeDomains: ['loop', 'messaging'] })
  assert.match(skill, /name: octo-ecosystem/)
  assert.match(skill, /### Loop/)
  assert.match(skill, /### Messaging/)
  assert.match(skill, /--version/)
})
