import assert from 'node:assert/strict'
import { test } from 'node:test'
import { downloadAttachment } from '../src/infra/octo/media.ts'

const KiB = 1024

function download(length, source, signal) {
  const headers = length === undefined ? {} : { 'Content-Length': String(length) }
  return downloadAttachment({
    apiBase: 'https://example.invalid/api',
    token: 'bf_' + 'x'.repeat(32),
    mediaMaxBytes: 64 * KiB,
    fetchImpl: async () => new Response(new ReadableStream(source, { highWaterMark: 0 }), { headers }),
  }, { url: 'test/data.bin', kind: 'file' }, signal)
}

test('media: an inflated Content-Length cannot force allocation of the claimed size', async () => {
  const { bytes } = await download(64 * KiB, {
    start(controller) {
      controller.enqueue(new Uint8Array(64).fill(73))
      controller.close()
    },
  })
  assert.deepEqual(bytes, Buffer.alloc(64, 73))
  assert.ok(bytes.buffer.byteLength <= 16 * KiB)
})

test('media: missing, inaccurate and malformed lengths preserve every chunk and its original bytes', async () => {
  for (const length of [undefined, 'invalid', 0, 8 * KiB, 16 * KiB]) {
    const scratch = new Uint8Array(8 * KiB)
    let part = 0
    const { bytes } = await download(length, {
      pull(controller) {
        if (++part > 2) return controller.close()
        controller.enqueue(scratch.fill(part))
      },
    })
    assert.deepEqual(bytes, Buffer.concat([Buffer.alloc(8 * KiB, 1), Buffer.alloc(8 * KiB, 2)]))
  }
})

test('media: either a declared or an actual overflow cancels the body and fails closed', async () => {
  for (const length of [64 * KiB + 1, 16]) {
    let cancelled = 0
    let reads = 0
    await assert.rejects(download(length, {
      pull(controller) {
        controller.enqueue(new Uint8Array(++reads === 1 ? 64 * KiB : 1))
      },
      cancel() { cancelled++ },
    }), { code: 'media_too_large' })
    assert.equal(reads, length > 64 * KiB ? 0 : 2)
    assert.equal(cancelled, 1)
  }
})

test('media: reaching Content-Length does not skip cancellation while awaiting EOF', async () => {
  const abort = new AbortController()
  const reason = new Error('test_cancel')
  let cancelled = 0
  await assert.rejects(download(32, {
    start(controller) { controller.enqueue(new Uint8Array(32)) },
    pull() { abort.abort(reason) },
    cancel() { cancelled++ },
  }, abort.signal), (error) => error === reason)
  assert.equal(cancelled, 1)
})
