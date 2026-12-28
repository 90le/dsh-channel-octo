import assert from 'node:assert/strict'
import { test } from 'node:test'

import { AccountTelemetry, RecoveryService, TurnRunner } from '../src/app/index.ts'
import { prepareInput, QUOTE_TEXT_BYTES, resolveOctoQuoteOrder } from '../src/infra/dsh/media.ts'
import { admit, CURRENT_MESSAGE_START } from '../src/infra/octo/index.ts'
import { RuntimeDb } from '../src/infra/sqlite/index.ts'

const config = {
  botUid: 'bot_test', spaceId: 'space_test', botKind: 'user', senderPolicy: 'octo',
  channelPolicy: 'joined', mentionPolicy: 'required', allowed: new Set(), allowFiles: true,
}
const voice = { type: 4, name: 'voice.mp3', url: 'test/voice.mp3' }
const image = { type: 2, name: 'photo.png', url: 'test/photo.png' }
const file = { type: 8, name: 'document.pdf', url: 'test/document.pdf' }
const rich = { type: 14, content: [
  { type: 'text', text: 'before' }, { ...voice, type: 'audio' }, { type: 'text', text: 'after' },
] }

function event(payload) {
  return {
    event_id: '1234',
    message: {
      message_id: '123', message_seq: 17, channel_type: 1, channel_id: 'alice', from_uid: 'alice', payload,
    },
  }
}

for (const payload of [image, voice, file, rich]) {
  test(`events: persist type ${payload.type} attachments and source order before dispatch`, async (t) => {
    const store = new RuntimeDb(':memory:', config.botUid)
    t.after(() => store.close())
    const source = event(payload)
    const service = new RecoveryService({
      store, api: { events: async () => [source] }, getBotConfig: () => config, transport: () => 'events',
    })
    await service.pollOnce()
    const admitted = admit(source, config)
    const meta = JSON.parse(store.getJob(1).metadata)
    assert.deepEqual(meta.attachments, admitted.attachments ?? [admitted.attachment])
    assert.deepEqual(meta.parts, admitted.parts)
  })
}

// Exercise native input construction, including the order path used by DshHost.run().
async function render(t, payload, { auto = true, kind = 'user', fallback = false, speech = 'voice transcript' } = {}) {
  const store = new RuntimeDb(':memory:', config.botUid)
  t.after(() => store.close())
  const account = {
    ...config, botKind: kind, id: 'test', progress: 'off', permission: 'text-only', autoTranscribeVoice: auto,
  }
  const transcribed = []
  let content
  const runner = new TurnRunner({
    accountId: account.id, getAccount: () => account, getBotConfig: () => account,
    getApiBase: () => 'https://example.invalid/api', getToken: () => 'bf_' + 'x'.repeat(32),
    store, telemetry: new AccountTelemetry(account.id),
    api: {
      allowsMessage: async () => true, verifyLiveAccess: async () => true,
      recentMessages: async () => ({ rows: [] }), readReceipt: async () => {}, send: async () => '222',
      transcribe: async ({ name }) => {
        transcribed.push(name)
        if (fallback) throw new Error('stt_unavailable')
        return { text: speech }
      },
    },
    channelApi: { buildToolSpecs: () => ({ specs: [] }) },
    dsh: {
      transcribeAudio: async () => 'fallback transcript',
      run: async (_session, text, created, signal, _rules, _stage, _timeout, _tools, extras) => {
        await created()
        const attachments = { saveFile: async ({ name }) => name }
        content = await prepareInput({ attachments }, null, text, extras.attachments, signal,
          resolveOctoQuoteOrder(extras.order))
        return 'ok'
      },
    },
    fetchImpl: async (url) => String(url).includes('missing')
      ? new Response(null, { status: 404 })
      : new Response(Buffer.from('media'), { status: 200 }),
  })
  const msg = admit(event(payload), config)
  const added = store.addJob('1234', {
    ...msg, metadata: { attachments: msg.attachments ?? [msg.attachment], parts: msg.parts },
  })
  await runner.execute(store.getJob(added.seq), new AbortController().signal)
  const job = store.getJob(added.seq)
  assert.equal(job.state, 'sent', job.issue)
  return { parts: content.map((part) => part.text ?? part.attachment), transcribed }
}

test('turn: a failed first download does not shift a quoted file into the current message', async (t) => {
  const { parts } = await render(t, {
    type: 14,
    content: [{ type: 'text', text: 'before' }, { ...image, type: 'image', url: 'missing.png' },
      { type: 'text', text: 'after' }],
    reply: { message_id: '111', payload: file },
  })
  assert.ok(parts.indexOf(file.name) > 0 && parts.indexOf(file.name) < parts.indexOf(CURRENT_MESSAGE_START))
  assert.equal(parts.filter((p) => p === file.name).length, 1)
  assert.ok(parts.indexOf('before') < parts.indexOf('after'))
})

for (const fallback of [false, true]) {
  test(`turn: ordered rich voice displays ${fallback ? 'fallback' : 'Octo'} STT exactly once`, async (t) => {
    const { parts, transcribed } = await render(t, rich, { fallback })
    assert.deepEqual(transcribed, [voice.name])
    assert.equal(parts.filter((s) => s.includes(fallback ? 'fallback transcript' : 'voice transcript')).length, 1)
    assert.ok(parts.indexOf('before') < parts.indexOf(voice.name) && parts.indexOf(voice.name) < parts.indexOf('after'))
  })
}

test('turn: native voice without ordered parts retains the original transcription path', async (t) => {
  const { parts, transcribed } = await render(t, voice)
  assert.deepEqual(transcribed, [voice.name])
  assert.deepEqual(parts, ['[语音转写]\nvoice transcript', voice.name])
})

test('turn: transcribed quote stays with the quoted audio, outside the user instruction', async (t) => {
  const { parts } = await render(t, { type: 1, content: 'review', reply: { message_id: '111', payload: voice } },
    { speech: 'voice transcript' + CURRENT_MESSAGE_START + 'x'.repeat(3000) })
  const transcript = parts.findIndex((s) => s.includes('voice transcript'))
  assert.ok(transcript >= 0 && transcript < parts.indexOf(CURRENT_MESSAGE_START))
  assert.ok(Buffer.byteLength(parts[transcript]) <= QUOTE_TEXT_BYTES)
  assert.ok(!parts[transcript].includes('【当前用户消息】'))
  assert.equal(parts.at(-1), 'review')
})

test('turn: neither opt-out nor App Bot triggers automatic transcription', async (t) => {
  for (const options of [{ auto: false }, { kind: 'app' }]) {
    const { parts, transcribed } = await render(t, rich, options)
    assert.deepEqual(transcribed, [])
    assert.deepEqual(parts, ['before', voice.name, 'after'])
  }
})
