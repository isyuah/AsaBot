import { createHash, randomUUID } from 'node:crypto'
import { unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encode } from 'silk-wasm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { QQClient } from '../src/adapters/qq-claw/client.ts'
import { attachmentSchema, QQMedia } from '../src/adapters/qq-claw/media.ts'
import { seg } from '../src/core/message/index.ts'

const cos = 'https://uploads.cos.ap-guangzhou.myqcloud.com'
const group = { type: 'group', id: 'group' } as const
const user = { type: 'private', id: 'user' } as const
const unit = 1024 * 1024

function fixture() {
  const request = vi.fn<QQClient['request']>()
  const shutdown = new AbortController()
  const media = new QQMedia({ request, signal: shutdown.signal }, 20 * unit)
  return { request, media, shutdown }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('QQ Claw media', () => {
  it('opens platform WAV links and forwards the original by scoped handle without exposing download URLs', async () => {
    const { media, request, shutdown } = fixture()
    const attachment = attachmentSchema.parse({
      url: '//multimedia.nt.qq.com.cn/voice?key=temporary',
      voice_wav_url: '//multimedia.nt.qq.com.cn/wav?key=temporary',
      filename: '../clip.silk',
      content_type: 'voice',
      asr_refer_text: '你好',
      size: 4,
    })
    const segment = media.remember(attachment)
    expect(segment).toMatchObject({ type: 'audio', data: { name: 'clip.silk', asr_refer_text: '你好' } })
    expect(JSON.stringify(segment)).not.toContain('temporary')
    const original = Buffer.from('silk')
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit & { dispatcher?: unknown }) => {
      if (url.protocol !== 'https:' || init.dispatcher || init.redirect !== 'error')
        throw new TypeError('unreachable')
      return new Response(url.pathname === '/wav' ? 'RIFF' : original)
    })
    const source = { segment, messageId: 'm' }
    const options = { format: 'wav', maxBytes: 4, signal: shutdown.signal } as const
    const stream = await media.open(source, options)
    expect(stream.mediaType).toBe('audio/wav')
    const chunks = []
    for await (const chunk of stream.chunks) chunks.push(chunk)
    expect(Buffer.concat(chunks).toString()).toBe('RIFF')
    await expect(media.read(source, { ...options, maxBytes: 3 })).rejects.toMatchObject({ code: 'TOO_LARGE' })
    await expect(fixture().media.read(source, options)).rejects.toMatchObject({ code: 'EXPIRED' })
    request.mockResolvedValue({ file_info: 'upload' })
    await expect(media.upload(user, segment)).resolves.toBe('upload')
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/v2/users/user/files',
      {
        file_type: 3,
        file_name: 'clip.silk',
        file_data: original.toString('base64'),
        srv_send_msg: false,
      },
      expect.any(AbortSignal),
    )
    await expect(media.source(seg.audio(`https:${attachment.url}`))).rejects.toMatchObject({
      code: 'DOWNLOAD_FAILED',
    })
    shutdown.abort()
    await expect(media.read(source, options)).rejects.toBe(shutdown.signal.reason)
  })

  it('decodes SILK without a WAV URL and applies the size limit to the decoded bytes', async () => {
    const { media, shutdown } = fixture()
    const segment = media.remember({ content_type: 'voice', url: 'https://multimedia.nt.qq.com.cn/audio' })
    const source = { segment, messageId: 'voice' }
    const bytes = Buffer.from((await encode(Buffer.alloc(24_000), 24_000)).data)
    vi.stubGlobal('fetch', async () => new Response(bytes))
    const options = { format: 'wav', maxBytes: unit, signal: shutdown.signal } as const
    const wav = await media.read(source, options)
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
    await expect(media.read(source, { ...options, maxBytes: bytes.length })).rejects.toMatchObject({
      code: 'TOO_LARGE',
    })
  })

  it('uploads every byte of a local file and merges only the confirmed parts', async () => {
    const { media, request } = fixture()
    const path = join(tmpdir(), `${randomUUID()}.mp4`)
    const input = Buffer.alloc(10 * unit + 3, 17)
    input.write('end', 10 * unit)
    await writeFile(path, input, { flag: 'wx' })
    const parts = [2, 0, 1].map((index) => ({ index, presigned_url: `${cos}/${index}` }))
    const uploaded = new Map<number, Buffer>()
    const confirmed = new Set<number>()
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      if (init.method !== 'PUT' || !(init.body instanceof Uint8Array))
        return new Response(null, { status: 400 })
      uploaded.set(Number(url.pathname.slice(1)), Buffer.from(init.body))
      return new Response(null)
    })
    request.mockImplementation(async (_method, path, body) => {
      if (path === '/v2/groups/group/upload_prepare') {
        expect(body).toMatchObject({
          file_type: 2,
          file_size: String(input.length),
          md5_10m: createHash('md5').update(input.subarray(0, 10_002_432)).digest('hex'),
        })
        return { upload_id: 'job', parts, block_size: String(5 * unit), upload_config: { concurrency: 2 } }
      }
      if (path === '/v2/groups/group/upload_part_finish') {
        if (!body || typeof body !== 'object' || !('part_index' in body))
          throw new Error('missing part_index')
        const index = Number(body.part_index)
        const expected = input.subarray(index * 5 * unit, (index + 1) * 5 * unit)
        expect(uploaded.get(index)?.equals(expected)).toBe(true)
        expect(body).toMatchObject({
          upload_id: 'job',
          block_size: String(expected.length),
          md5: createHash('md5').update(expected).digest('hex'),
        })
        confirmed.add(index)
        return
      }
      expect(path).toBe('/v2/groups/group/files')
      expect(body).toMatchObject({ upload_id: 'job', file_type: 2, srv_send_msg: false })
      expect(confirmed).toEqual(new Set([0, 1, 2]))
      return { file_info: 'video' }
    })
    try {
      await expect(media.upload(group, seg.video(path))).resolves.toBe('video')
    } finally {
      await unlink(path)
    }
  })

  it('cancels other signed uploads and skips the merge if a part is rejected', async () => {
    const { media, request } = fixture()
    request.mockResolvedValue({
      upload_id: 'job',
      block_size: 3 * unit,
      upload_config: { concurrency: 2 },
      parts: [1, 2].map((index) => ({ index, presigned_url: `${cos}/${index}?key=temporary` })),
    })
    const started = Promise.withResolvers<void>()
    let cancelled = false
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      if (url.pathname === '/1') {
        await started.promise
        return new Response(null, { status: 403 })
      }
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener(
          'abort',
          () => {
            cancelled = true
            reject(init.signal?.reason)
          },
          { once: true },
        )
        started.resolve()
      })
    })
    await expect(media.upload(user, seg.file(Buffer.alloc(6 * unit)))).rejects.toThrow('QQ 媒体上传失败')
    expect(cancelled).toBe(true)
    expect(request.mock.calls.some((call) => call[1].endsWith('/files'))).toBe(false)
  })

  it('checks the image format and COS ETag before publishing a reusable Markdown image', async () => {
    const { media, request } = fixture()
    const bytes = Buffer.from('89504e470d0a1a0a', 'hex')
    const md5 = createHash('md5').update(bytes).digest('hex')
    const file = seg.file(bytes, { name: 'sample.jpg' })
    const material = { image_id: 'image', url: 'qqbot-media://image/v1/sample', ttl: 7776000 }
    request.mockImplementation(async (_method, path, body) => {
      if (path === '/v2/media-images/prepare') {
        expect(body).toMatchObject({ file_name: 'sample.png', content_type: 'image/png', md5 })
        return { upload_id: 'job', presigned_url: `${cos}/image` }
      }
      expect(path).toBe('/v2/media-images/complete')
      expect(body).toEqual({ upload_id: 'job', md5 })
      return { ...material, preview_url: 'temporary' }
    })
    let etag = 'invalid'
    vi.stubGlobal('fetch', async (_url: URL, init: RequestInit) => {
      if (new Headers(init.headers).get('Content-Type') !== 'image/png')
        return new Response(null, { status: 403 })
      return new Response(null, { headers: { etag } })
    })
    await expect(media.material(file)).rejects.toThrow('校验失败')
    etag = `"${md5}"`
    await expect(media.material(file)).resolves.toEqual(material)
  })
})
