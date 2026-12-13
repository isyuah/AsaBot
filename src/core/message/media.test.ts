import { describe, expect, it, vi } from 'vitest'
import { FakeBot } from '../../testing/fake-bot.ts'
import { createSession } from '../event/session.ts'
import type { InteractionRuntime } from '../interaction/types.ts'
import { seg } from './index.ts'
import type { MediaSourceReader } from './media.ts'
import { MediaError } from './media.ts'
import type { Message } from './types.ts'

const interactions: InteractionRuntime = {
  defaultTimeout: 60_000,
  maxTimeout: 1_800_000,
  async start() {
    return undefined
  },
  handle() {
    return false
  },
  consumeText() {
    return undefined
  },
  async poll() {
    throw new Error('Polls require the application interaction runtime')
  },
}
const services = { interactions, prompt: async () => null }

function session(message: Message, mediaReader: MediaSourceReader) {
  return createSession(
    {
      id: 'event-1',
      platform: 'fake',
      selfId: 'bot',
      time: Date.now(),
      raw: undefined,
      bot: new FakeBot('bot'),
      messageId: 'message-1',
      userId: 'peer',
      messageType: 'private',
      message,
      sender: { userId: 'peer', nickname: 'Peer' },
      isSuperuser: false,
      isBotAdmin: false,
      mediaReader,
    },
    services,
  )
}

describe('session media', () => {
  it('lists trusted inbound segments and reads their bytes and metadata', async () => {
    const image = seg.image('opaque-image', { summary: 'photo' })
    const bytes = Buffer.from('89504e470d0a1a0a00000000', 'hex')
    const read = vi.fn(async () => Buffer.from(bytes))
    const current = session([image], { read })
    const [reference] = await current.media.list()

    expect(reference).toMatchObject({ kind: 'image', source: 'message', messageId: 'message-1' })
    await expect(current.media.read(reference as NonNullable<typeof reference>)).resolves.toMatchObject({
      data: bytes,
      size: bytes.length,
      mediaType: 'image/png',
    })
    await expect(current.media.read(image)).resolves.toMatchObject({
      size: bytes.length,
      mediaType: 'image/png',
    })
    await expect(current.media.read(seg.image('opaque-image'))).rejects.toMatchObject({ code: 'INVALID_REF' })
    await expect(current.media.read(image, { maxBytes: 4 })).rejects.toMatchObject({ code: 'TOO_LARGE' })
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('releases one cancelled reader while another shared read completes', async () => {
    const image = seg.image('shared-image')
    let complete: ((bytes: Buffer) => void) | undefined
    let operationSignal: AbortSignal | undefined
    const reader = vi.fn(
      (_source, options: { signal: AbortSignal }) =>
        new Promise<Buffer>((resolve) => {
          complete = resolve
          operationSignal = options.signal
        }),
    )
    const current = session([image], { read: reader })
    const firstController = new AbortController()
    const secondController = new AbortController()
    const first = current.media.read(image, { signal: firstController.signal })
    const second = current.media.read(image, { signal: secondController.signal })
    await new Promise<void>((resolve) => setImmediate(resolve))
    firstController.abort(new DOMException('first reader stopped', 'AbortError'))

    await expect(first).rejects.toMatchObject({ name: 'AbortError', message: 'first reader stopped' })
    expect(operationSignal?.aborted).toBe(false)
    if (!complete) throw new Error('The test reader was not started')
    complete(Buffer.from('image bytes'))
    await expect(second).resolves.toMatchObject({ size: 11 })
    expect(reader).toHaveBeenCalledTimes(1)
  })

  it('ends the buffered stream immediately after the last byte', async () => {
    const file = seg.file('buffered')
    const data = Buffer.from('abc')
    const current = session([file], { read: async () => data })
    const stream = await current.media.open(file)
    const iterator = stream.chunks[Symbol.asyncIterator]()
    try {
      expect(await iterator.next()).toEqual({ done: false, value: data })
      expect((await iterator.next()).done).toBe(true)
    } finally {
      await stream.close()
    }
  })

  it('streams from adapters directly and closes after an early exit', async () => {
    const image = seg.image('stream-image')
    const close = vi.fn(async () => {})
    const reader: MediaSourceReader = {
      read: vi.fn(async () => Buffer.from('buffer fallback')),
      open: vi.fn(async () => ({
        chunks: (async function* () {
          yield Buffer.from('first')
          yield Buffer.from('second')
        })(),
        size: 11,
        close,
      })),
    }
    const current = session([image], reader)
    const opened = await current.media.open(image)
    const chunks: string[] = []
    for await (const chunk of opened.chunks) {
      chunks.push(Buffer.from(chunk).toString())
      break
    }

    expect(chunks).toEqual(['first'])
    expect(close).toHaveBeenCalledTimes(1)
    expect(reader.read).not.toHaveBeenCalled()
  })

  it('maps unsupported format conversion to the stable media error contract', async () => {
    const image = seg.image('opaque-image')
    const current = session([image], { read: async () => Buffer.from('bytes') })

    await expect(current.media.read(image, { format: 'wav' })).rejects.toBeInstanceOf(MediaError)
    await expect(current.media.read(image, { format: 'wav' })).rejects.toMatchObject({ code: 'UNSUPPORTED' })
  })

  it('does not start a read for an already aborted caller', async () => {
    const image = seg.image('cancelled-image')
    const reader = vi.fn(async () => Buffer.from('image'))
    const current = session([image], { read: reader })
    const controller = new AbortController()
    const reason = new DOMException('caller stopped', 'AbortError')
    controller.abort(reason)

    await expect(current.media.read(image, { signal: controller.signal })).rejects.toBe(reason)
    expect(reader).not.toHaveBeenCalled()
  })
})
