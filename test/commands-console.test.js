import assert from 'node:assert/strict'
import test from 'node:test'
import { SAFE_COMMANDS, isValidModelArg, parseSafeCommand } from '../src/im-controls.js'
import { BOT_COMMANDS, botCommandMenu, setBotCommands } from '../src/bot-commands.js'

const enabled = { sendMode: 'queue', dmCommands: 'safe', groupCommands: 'safe', allowFiles: false }
const dm = { channelType: 1, routeAllowed: true, actorApproved: true }
const group = { ...dm, channelType: 2, botUid: 'octo_bot', isBotOwner: true, mention: { uids: ['octo_bot'] } }
const topic = { ...group, channelType: 5 }
const blocked = { kind: 'blocked' }

test('SAFE_COMMANDS and BOT_COMMANDS expose the full Wave 1 command set', () => {
  const expectedNames = ['help', 'status', 'new', 'stop', 'compact', 'rules', 'tools', 'model']
  assert.deepEqual([...SAFE_COMMANDS], expectedNames)
  assert.deepEqual(BOT_COMMANDS.map(item => item.command), expectedNames)
  assert.deepEqual(botCommandMenu('publish').map(item => item.command), expectedNames)
  assert.deepEqual(botCommandMenu('clear'), [])
})

test('DM supports /rules, /tools, and /model without argument', () => {
  for (const name of ['help', 'status', 'new', 'stop', 'rules', 'tools', 'model']) {
    assert.deepEqual(parseSafeCommand(`/${name}`, enabled, dm), { kind: 'command', command: name })
    assert.deepEqual(parseSafeCommand(` /${name.toUpperCase()} \t`, enabled, dm), { kind: 'command', command: name })
    assert.deepEqual(parseSafeCommand(`/${name}`, { dmCommands: 'off' }, dm), blocked)
  }
})

test('group and topic support /rules, /tools, /model only for owner with direct mention', () => {
  for (const name of ['rules', 'tools', 'model']) {
    assert.deepEqual(parseSafeCommand(`@Octo /${name}`, enabled, group), { kind: 'command', command: name })
    assert.deepEqual(parseSafeCommand(`@[octo_bot:Octo] /${name}`, enabled, topic), { kind: 'command', command: name })
    assert.deepEqual(parseSafeCommand(`@Octo /${name}`, enabled, { ...group, isBotOwner: false }), blocked)
    assert.deepEqual(parseSafeCommand(`@Octo /${name}`, enabled, { ...group, mention: { uids: ['other'] } }), blocked)
    assert.deepEqual(parseSafeCommand(`@Octo /${name}`, { dmCommands: 'safe' }, group), blocked)
  }
})

test('/model accepts a single safe printable ASCII argument', () => {
  const validArgs = [
    'default',
    'deepseek-chat',
    'deepseek:reasoner',
    'openai/gpt-4.1',
    'anthropic/claude-sonnet-4@20250514',
    'preset_1.2+fast',
    'a'.repeat(128),
  ]
  for (const arg of validArgs) {
    assert.equal(isValidModelArg(arg), true, arg)
    assert.deepEqual(parseSafeCommand(`/model ${arg}`, enabled, dm), {
      kind: 'command',
      command: 'model',
      arg,
    })
    assert.deepEqual(parseSafeCommand(`@Octo /model ${arg}`, enabled, group), {
      kind: 'command',
      command: 'model',
      arg,
    })
  }
})

test('/model blocks shell injection, traversal, control, invisible, multiline, and oversized arguments', () => {
  const invalidInputs = [
    '/model gpt-4o;whoami',
    '/model gpt-4o|cat',
    '/model gpt-4o&&id',
    '/model $(id)',
    '/model `whoami`',
    '/model ../etc/passwd',
    '/model foo/../bar',
    '/model -rf',
    '/model two args',
    '/model gpt-4o\nnext',
    '/model gpt-4o\r\nnext',
    '/model gpt-4o\u200b',
    '/model \u200bgpt-4o',
    '/model gpt-4o\x00',
    '/model ' + 'a'.repeat(129),
    '/model 中文模型',
    '/model/foo',
    '/rules/foo',
    '/tools/foo',
    '/rules extra',
    '/tools extra',
    '/help extra',
    '/status extra',
    '/new extra',
    '/stop extra',
  ]
  for (const input of invalidInputs) {
    assert.deepEqual(parseSafeCommand(input, enabled, dm), blocked, input)
  }
})

test('POSIX absolute path passthrough remains intact for non-reserved prefixes', () => {
  for (const input of ['/srv/agents/config.yaml', '/tmp/report.md\nplease inspect', '/home/user/project/file']) {
    assert.deepEqual(parseSafeCommand(input, { dmCommands: 'off' }, dm), { kind: 'text' }, input)
    assert.deepEqual(parseSafeCommand(`@Octo ${input}`, enabled, group), { kind: 'text' }, input)
  }
})

test('App Bot menu constraint remains enforced', async () => {
  await assert.rejects(
    setBotCommands({ apiBase: 'https://octo.invalid', token: 'app_synthetic_token', fetchImpl: () => { throw Error('unexpected') } }, 'publish', new AbortController().signal),
    /^Error: app_bot_operation_unavailable$/
  )
})
