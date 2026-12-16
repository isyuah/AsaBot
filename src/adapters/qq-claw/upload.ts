import { createHash } from 'node:crypto'
import { setTimeout as delay, setImmediate } from 'node:timers/promises'
import { z } from 'zod'
import type { MessageTarget } from '../../core/bot.ts'
import type { MediaKind } from '../../core/message/media.ts'
import { remoteDispatcher } from '../media-source.ts'
import { QQApiError, type QQClient } from './client.ts'

type Client = Pick<QQClient, 'request'>
interface MediaFile {
  bytes: Buffer | Blob
  size: number
  name: string
}

const megabyte = 1024 * 1024
const fileTypes = { image: 1, video: 2, audio: 3, file: 4 }
const softLimits = { image: 20, video: 30, audio: 20, file: 200 }
const completed = z.object({ file_info: z.string().min(1) })
const presigned = z.url({ protocol: /^https$/ }).max(16384)
const upload = z.object({ upload_id: z.string().min(1) })
const prepared = upload.extend({
  block_size: z.coerce.number().int().positive(),
  parts: z.array(z.object({ index: z.int().nonnegative(), presigned_url: presigned })).min(1),
  upload_config: z
    .object({
      concurrency: z.int().positive().default(1),
      retry_delay: z.int().nonnegative().default(1),
      retry_timeout: z.int().nonnegative().default(300),
    })
    .prefault({}),
})
const materialPrepared = upload.extend({ presigned_url: presigned })
const material = z.object({
  image_id: z.string().min(1),
  url: z.string().regex(/^qqbot-media:\/\/image\/v1\/\S+$/),
  ttl: z.int().nonnegative(),
})

async function slice(bytes: Blob | Buffer, start: number, end: number) {
  if (Buffer.isBuffer(bytes)) return bytes.subarray(start, end)
  return Buffer.from(await bytes.slice(start, end).arrayBuffer())
}

async function digests(file: MediaFile, signal: AbortSignal) {
  const md5 = createHash('md5')
  const sha1 = createHash('sha1')
  const head = createHash('md5')
  // QQ defines md5_10m over exactly 10,002,432 bytes.
  const prefixLength = 10_002_432
  const step = 4 * megabyte
  for (let offset = 0; offset < file.size; offset += step) {
    signal.throwIfAborted()
    const block = await slice(file.bytes, offset, offset + step)
    md5.update(block)
    sha1.update(block)
    if (offset < prefixLength) head.update(block.subarray(0, prefixLength - offset))
    if (Buffer.isBuffer(file.bytes)) await setImmediate()
  }
  return { md5: md5.digest('hex'), sha1: sha1.digest('hex'), md5_10m: head.digest('hex') }
}

async function put(address: string, bytes: Buffer, signal: AbortSignal, contentType?: string) {
  const url = new URL(address)
  if (url.username || url.password || url.port) throw new Error('QQ 上传地址无效')
  const cos = /^[a-z0-9-]+\.cos\.[a-z0-9-]+\.myqcloud\.com$/.test(url.hostname)
  const dispatcher = cos ? undefined : remoteDispatcher(url)
  const init = {
    method: 'PUT',
    body: new Uint8Array(bytes),
    headers: contentType ? { 'Content-Type': contentType } : undefined,
    redirect: 'error' as const,
    signal,
    dispatcher,
  }
  try {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted()
      let status: number | undefined
      try {
        const response = await fetch(url, init)
        status = response.status
        await response.body?.cancel()
        if (response.ok) return response.headers.get('etag')?.replace(/^"|"$/g, '')
      } catch {
        signal.throwIfAborted()
      }
      if (attempt === 2 || (status && status < 500 && status !== 408 && status !== 429))
        throw new Error('QQ 媒体上传失败')
      await delay(1000 * 2 ** attempt, undefined, { signal })
    }
  } finally {
    await dispatcher?.destroy()
  }
}

async function confirmPart(
  confirm: () => Promise<unknown>,
  config: z.output<typeof prepared>['upload_config'],
  signal: AbortSignal,
) {
  const deadline = Date.now() + config.retry_timeout * 1000
  const wait = Math.max(1, config.retry_delay) * 1000
  for (;;) {
    try {
      await confirm()
      return
    } catch (error) {
      signal.throwIfAborted()
      // QQ can still be transferring a successfully uploaded part from COS.
      if (!(error instanceof QQApiError) || error.code !== 40093001 || Date.now() + wait > deadline)
        throw error
      await delay(wait, undefined, { signal })
    }
  }
}

async function uploadParts(
  client: Client,
  path: string,
  file: MediaFile,
  fileType: number,
  signal: AbortSignal,
) {
  const metadata = {
    file_type: fileType,
    file_size: String(file.size),
    file_name: file.name,
    ...(await digests(file, signal)),
  }
  const { upload_id, block_size, parts, upload_config } = prepared.parse(
    await client.request('POST', `${path}/upload_prepare`, metadata, signal),
  )
  // Confirm with the exact server-supplied indices, independently of response order.
  parts.sort((a, b) => a.index - b.index)
  const first = parts[0]?.index
  if (
    (first !== 0 && first !== 1) ||
    parts.length !== Math.ceil(file.size / block_size) ||
    parts.some((part, offset) => part.index !== first + offset)
  )
    throw new Error('QQ 分片列表不完整')

  const abort = new AbortController()
  const combined = AbortSignal.any([signal, abort.signal])
  const pending = parts.entries()
  const worker = async () => {
    for (const [offset, part] of pending) {
      combined.throwIfAborted()
      const bytes = await slice(file.bytes, offset * block_size, (offset + 1) * block_size)
      await put(part.presigned_url, bytes, combined)
      const params = {
        upload_id,
        part_index: part.index,
        block_size: String(bytes.length),
        md5: createHash('md5').update(bytes).digest('hex'),
      }
      await confirmPart(
        () => client.request('POST', `${path}/upload_part_finish`, params, combined),
        upload_config,
        combined,
      )
    }
  }
  const count = Math.min(parts.length, upload_config.concurrency, 10)
  const workers = Array.from({ length: count }, worker)
  try {
    await Promise.all(workers)
    return { upload_id }
  } catch (error) {
    abort.abort()
    await Promise.allSettled(workers)
    signal.throwIfAborted()
    throw error
  }
}

export async function uploadMedia(
  client: Client,
  target: MessageTarget,
  kind: MediaKind,
  file: MediaFile,
  signal: AbortSignal,
) {
  const path = `/v2/${target.type === 'private' ? 'users/' : 'groups/'}${encodeURIComponent(target.id)}`
  const file_type = file.size > softLimits[kind] * megabyte ? fileTypes.file : fileTypes[kind]
  const content =
    file.size >= 5 * megabyte
      ? await uploadParts(client, path, file, file_type, signal)
      : { file_data: (await slice(file.bytes, 0, file.size)).toString('base64') }
  const body = { ...content, file_type, file_name: file.name, srv_send_msg: false }
  return completed.parse(await client.request('POST', `${path}/files`, body, signal)).file_info
}

export async function uploadMaterial(
  client: Client,
  name: string,
  bytes: Buffer,
  type: string,
  signal: AbortSignal,
) {
  if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(type))
    throw new Error('QQ 素材仅支持 PNG、JPEG、GIF 或 WebP 图片')
  const ext = type === 'image/jpeg' ? 'jpg' : type.slice(6)
  const metadata = {
    file_name: `${name.replace(/\.[^.]+$/, '')}.${ext}`,
    file_size: bytes.length,
    content_type: type,
    md5: createHash('md5').update(bytes).digest('hex'),
    sha1: createHash('sha1').update(bytes).digest('hex'),
  }
  const { upload_id, presigned_url } = materialPrepared.parse(
    await client.request('POST', '/v2/media-images/prepare', metadata, signal),
  )
  const md5 = await put(presigned_url, bytes, signal, type)
  if (md5?.toLowerCase() !== metadata.md5) throw new Error('QQ 图片素材上传校验失败')
  return material.parse(await client.request('POST', '/v2/media-images/complete', { upload_id, md5 }, signal))
}
