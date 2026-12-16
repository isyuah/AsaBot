import { randomUUID } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import { stat } from 'node:fs/promises'
import { z } from 'zod'
import type { MessageTarget } from '../../core/bot.ts'
import {
  detectMediaType,
  MediaError,
  type MediaKind,
  type MediaReadOptions,
  type MediaSegment,
  type MediaSourceReader,
  type MediaSourceStream,
} from '../../core/message/media.ts'
import {
  base64Media,
  bufferMediaStream,
  downloadStream,
  mediaName,
  remoteMedia,
  remoteMediaStream,
  silkToWav,
} from '../media-source.ts'
import type { QQClient } from './client.ts'
import { uploadMaterial, uploadMedia } from './upload.ts'

const mediaPrefix = 'qq-claw-media:'
const maxSize = 200 * 1024 * 1024
const names = { image: 'image.png', audio: 'voice.silk', video: 'video.mp4', file: 'file.bin' }
const knownNames = new Map([
  ['audio/mpeg', 'voice.mp3'],
  ['audio/wav', 'voice.wav'],
  ['audio/ogg', 'voice.ogg'],
  ['image/jpeg', 'image.jpg'],
  ['image/gif', 'image.gif'],
  ['image/webp', 'image.webp'],
])
type ReadOptions = Required<Pick<MediaReadOptions, 'format' | 'maxBytes' | 'signal'>>
const address = z
  .string()
  .max(16384)
  .regex(/^(?:https?:)?\/\//i)

export const attachmentSchema = z.looseObject({
  url: address,
  filename: z.string().optional(),
  content_type: z.string().optional(),
  size: z.coerce.number().int().nonnegative().optional(),
  voice_wav_url: z.union([address, z.literal('')]).optional(),
  asr_refer_text: z.string().optional(),
})

interface Attachment {
  name: string
  url: string
  wav?: string
  silk: boolean
  expires: number
}

function attachmentKind(attachment: z.output<typeof attachmentSchema>): MediaKind {
  const kind = attachment.content_type?.split('/', 1)[0]?.toLowerCase()
  if (
    kind === 'voice' ||
    attachment.voice_wav_url ||
    /\.(?:amr|silk|slk|slac)$/i.test(attachment.filename ?? '')
  )
    return 'audio'
  return kind === 'image' || kind === 'audio' || kind === 'video' ? kind : 'file'
}

// Only links supplied by QQ on incoming messages may use the default CDN route.
function isQQMedia(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    /^(?:[a-z0-9-]+\.)?(?:multimedia\.nt\.qq\.com(?:\.cn)?|grouppro\.grouppro\.qq\.com)$/.test(url.host)
  )
}

function failure(error: unknown, signal: AbortSignal): never {
  signal.throwIfAborted()
  if (error instanceof MediaError) throw error
  if (error instanceof Error && error.message.includes('大小限制')) throw new MediaError('TOO_LARGE')
  if (error instanceof Error && /HTTP (403|404|410)/.test(error.message)) throw new MediaError('EXPIRED')
  throw new MediaError('DOWNLOAD_FAILED')
}

async function* streamBytes(stream: MediaSourceStream, signal: AbortSignal) {
  try {
    yield* stream.chunks
  } catch (error) {
    failure(error, signal)
  }
}

function fileName(name: string | undefined) {
  return mediaName(name?.replaceAll('\0', '').replace(/[\r\n]/g, ''))
}

export class QQMedia implements MediaSourceReader {
  readonly #references = new Map<string, Attachment>()
  readonly #client: Pick<QQClient, 'request' | 'signal'>
  readonly #limit: number

  constructor(client: Pick<QQClient, 'request' | 'signal'>, maxBytes: number) {
    this.#client = client
    this.#limit = Math.min(maxBytes, maxSize)
  }

  remember(attachment: z.output<typeof attachmentSchema>): MediaSegment {
    const { content_type, size, url, voice_wav_url, asr_refer_text } = attachment
    const type = attachmentKind(attachment)
    const file = mediaPrefix + randomUUID()
    const name = fileName(attachment.filename) ?? knownNames.get(content_type ?? '') ?? names[type]
    const expires = Date.now() + 3600_000
    const wav =
      type === 'audio' ? voice_wav_url || (content_type === 'audio/wav' ? url : undefined) : undefined
    const silk = content_type === 'voice' || content_type === 'audio/silk' || /\.(?:silk|slk)$/i.test(name)
    this.#references.set(file, { name, url, wav, silk, expires })
    if (this.#references.size > 4096) {
      const oldest = this.#references.keys().next()
      if (!oldest.done) this.#references.delete(oldest.value)
    }
    const mime_type = content_type === 'voice' ? 'audio/silk' : content_type
    const data = {
      file,
      name,
      size,
      mime_type,
      expires_at: expires,
      ...(asr_refer_text && { asr_refer_text }),
    }
    return { type, data }
  }

  #resolve(file: string) {
    const entry = this.#references.get(file)
    if (!entry || entry.expires <= Date.now()) throw new MediaError('EXPIRED')
    return entry
  }

  async #open(file: string, options: ReadOptions): Promise<MediaSourceStream> {
    const signal = AbortSignal.any([this.#client.signal, options.signal])
    signal.throwIfAborted()
    const entry = this.#resolve(file)
    const value = options.format === 'wav' ? entry.wav : entry.url
    const limit = Math.min(this.#limit, options.maxBytes)
    if (!value) {
      if (!entry.silk) throw new MediaError('UNSUPPORTED')
      const original = await this.#read(file, {
        format: 'original',
        maxBytes: Math.min(limit, 1024 * 1024),
        signal,
      })
      let bytes: Buffer
      try {
        bytes = await silkToWav(original)
      } catch {
        signal.throwIfAborted()
        throw new MediaError('DECODE_FAILED')
      }
      signal.throwIfAborted()
      if (bytes.length > limit) throw new MediaError('TOO_LARGE')
      return bufferMediaStream(bytes, 'audio/wav')
    }
    try {
      const url = new URL(value.startsWith('//') ? `https:${value}` : value)
      const open = isQQMedia(url) ? downloadStream : remoteMediaStream
      const stream = await open(url, signal, limit)
      return {
        ...stream,
        chunks: streamBytes(stream, signal),
        mediaType: options.format === 'wav' ? 'audio/wav' : stream.mediaType,
      }
    } catch (error) {
      return failure(error, signal)
    }
  }

  async #read(file: string, options: ReadOptions) {
    const stream = await this.#open(file, options)
    const chunks: Uint8Array[] = []
    try {
      for await (const bytes of stream.chunks) chunks.push(bytes)
      return Buffer.concat(chunks)
    } finally {
      await stream.close()
    }
  }

  readonly open: NonNullable<MediaSourceReader['open']> = ({ segment }, options) =>
    this.#open(segment.data.file, options)
  readonly read: MediaSourceReader['read'] = ({ segment }, options) => this.#read(segment.data.file, options)

  #signal(signal?: AbortSignal) {
    return AbortSignal.any([this.#client.signal, AbortSignal.timeout(300_000), ...(signal ? [signal] : [])])
  }

  async #source(segment: MediaSegment, signal: AbortSignal, limit: number) {
    signal.throwIfAborted()
    const file = segment.data.file
    let name = segment.type === 'file' ? fileName(segment.data.name) : undefined
    let bytes: Buffer | Blob
    try {
      if (file.startsWith(mediaPrefix)) {
        name ??= this.#resolve(file).name
        bytes = await this.#read(file, { format: 'original', signal, maxBytes: limit })
      } else if (file.startsWith('base64://')) {
        bytes = base64Media(file.slice(9), limit)
      } else {
        const url = new URL(file)
        name ??= fileName(decodeURIComponent(url.pathname))
        if (url.protocol === 'file:') {
          if (url.host || !(await stat(url)).isFile()) throw new MediaError('UNAVAILABLE')
          // Keep large local files on disk during hashing and parallel part uploads.
          bytes = await openAsBlob(url)
        } else bytes = await remoteMedia(url, signal, limit)
      }
    } catch (error) {
      return failure(error, signal)
    }
    signal.throwIfAborted()
    const size = bytes instanceof Blob ? bytes.size : bytes.length
    if (!size) throw new MediaError('UNAVAILABLE')
    if (size > limit) throw new MediaError('TOO_LARGE')
    if (!name && Buffer.isBuffer(bytes)) name = knownNames.get(detectMediaType(bytes, undefined))
    return { name: name ?? names[segment.type], bytes, size }
  }

  async #buffer(segment: MediaSegment, combined: AbortSignal, limit: number) {
    const file = await this.#source(segment, combined, limit)
    const bytes = file.bytes instanceof Blob ? Buffer.from(await file.bytes.arrayBuffer()) : file.bytes
    combined.throwIfAborted()
    return { name: file.name, bytes }
  }

  async source(segment: MediaSegment, signal?: AbortSignal) {
    return this.#buffer(segment, this.#signal(signal), this.#limit)
  }

  async upload(target: MessageTarget, segment: MediaSegment, signal?: AbortSignal) {
    const combined = this.#signal(signal)
    const file = await this.#source(segment, combined, this.#limit)
    return uploadMedia(this.#client, target, segment.type, file, combined)
  }

  async material(segment: MediaSegment, signal?: AbortSignal) {
    const combined = this.#signal(signal)
    const { name, bytes } = await this.#buffer(segment, combined, Math.min(this.#limit, 10 * 1024 * 1024))
    return uploadMaterial(this.#client, name, bytes, detectMediaType(bytes, undefined), combined)
  }
}
