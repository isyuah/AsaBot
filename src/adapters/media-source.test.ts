import { afterEach, describe, expect, it, vi } from 'vitest'
import { remoteMediaStream } from './media-source.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('remote media streams', () => {
  it('streams bounded bytes and releases the response on early close', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from('ab'))
        controller.enqueue(Buffer.from('cd'))
      },
      cancel() {
        cancelled = true
      },
    })
    const fetchMock = vi.fn(async () => new Response(body, { headers: { 'content-length': '4' } }))
    vi.stubGlobal('fetch', fetchMock)
    const stream = await remoteMediaStream(new URL('https://8.8.8.8/media'), new AbortController().signal, 4)
    const iterator = stream.chunks[Symbol.asyncIterator]()

    await expect(iterator.next()).resolves.toMatchObject({ value: Buffer.from('ab') })
    await stream.close()

    expect(cancelled).toBe(true)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('rejects a declared content length over the configured limit', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(Buffer.from('large'), { headers: { 'content-length': '5' } })),
    )

    await expect(
      remoteMediaStream(new URL('https://8.8.8.8/media'), new AbortController().signal, 4),
    ).rejects.toThrow('大小限制')
  })
})
