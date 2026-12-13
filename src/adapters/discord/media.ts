import { randomUUID } from 'node:crypto'
import { MediaError, type MediaSegment, type MediaSourceReader } from '../../core/message/media.ts'
import {
  base64Media,
  download,
  downloadStream,
  localMedia,
  mediaName,
  remoteMedia,
  remoteMediaStream,
} from '../media-source.ts'
import type { DiscordAttachment } from './transport.ts'

const prefix = 'discord-attachment:'
const defaultNames = { image: 'image.png', video: 'video.mp4', audio: 'audio.mp3', file: 'file.bin' }

// Only platform-issued handles can use the default network route to Discord's CDN.
function isDiscordCdn(url: URL): boolean {
  return url.protocol === 'https:' && url.host === 'cdn.discordapp.com' && !url.username && !url.password
}

function readAttachment(url: URL, signal: AbortSignal, limit: number) {
  const read = isDiscordCdn(url) ? download : remoteMedia
  return read(url, signal, limit)
}

export class DiscordMedia implements MediaSourceReader {
  readonly #files = new Map<string, { url: URL; expiresAt: number; name: string }>()
  readonly #shutdown: AbortSignal
  readonly #limit: number

  constructor(shutdown: AbortSignal, limit: number) {
    this.#shutdown = shutdown
    this.#limit = limit
  }

  remember(attachment: DiscordAttachment) {
    const { size, contentType } = attachment
    const kind = contentType?.split('/')[0]
    const type = kind === 'image' || kind === 'video' || kind === 'audio' ? kind : 'file'
    const url = new URL(attachment.url)
    const expiresAt =
      Number.parseInt(url.searchParams.get('ex') ?? '', 16) * 1000 || Date.now() + 24 * 3600_000
    const file = `${prefix}${randomUUID()}`
    const name = mediaName(attachment.name) ?? defaultNames[type]
    this.#files.set(file, { url, expiresAt, name })
    if (this.#files.size > 4096) {
      const oldest = this.#files.keys().next()
      if (!oldest.done) this.#files.delete(oldest.value)
    }
    return { type, data: { file, size, name, mime_type: contentType, expires_at: expiresAt } }
  }

  #resolve(file: string) {
    const source = this.#files.get(file)
    if (!source || source.expiresAt <= Date.now()) throw new MediaError('EXPIRED')
    return source
  }

  async #download<T>(
    handle: string,
    options: Parameters<MediaSourceReader['read']>[1],
    fetcher: (url: URL, signal: AbortSignal, limit: number) => Promise<T>,
  ) {
    if (options.format !== 'original') throw new MediaError('UNSUPPORTED')
    const signal = AbortSignal.any([this.#shutdown, options.signal])
    const { url } = this.#resolve(handle)
    try {
      return await fetcher(url, signal, Math.min(this.#limit, options.maxBytes))
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof Error && error.message.includes('大小限制')) throw new MediaError('TOO_LARGE')
      if (error instanceof Error && /HTTP (403|404)/.test(error.message)) throw new MediaError('EXPIRED')
      throw new MediaError('DOWNLOAD_FAILED')
    }
  }

  readonly read: MediaSourceReader['read'] = (source, options) =>
    this.#download(source.segment.data.file, options, readAttachment)
  readonly open: NonNullable<MediaSourceReader['open']> = (source, options) =>
    this.#download(source.segment.data.file, options, (url, signal, limit) => {
      const open = isDiscordCdn(url) ? downloadStream : remoteMediaStream
      return open(url, signal, limit)
    })

  async upload(segment: MediaSegment) {
    const source = segment.data.file
    const signal = AbortSignal.any([this.#shutdown, AbortSignal.timeout(30_000)])
    signal.throwIfAborted()
    let name = segment.type === 'file' ? mediaName(segment.data.name) : undefined
    let attachment: Buffer
    if (source.startsWith('base64://')) {
      attachment = base64Media(source.slice(9), this.#limit)
    } else if (source.startsWith(prefix)) {
      const handle = this.#resolve(source)
      name ??= handle.name
      attachment = await readAttachment(handle.url, signal, this.#limit)
    } else {
      const url = new URL(source)
      name ??= mediaName(decodeURIComponent(url.pathname))
      attachment =
        url.protocol === 'file:'
          ? await localMedia(url, signal, this.#limit)
          : await remoteMedia(url, signal, this.#limit)
    }
    if (attachment.length === 0 || attachment.length > this.#limit) throw new MediaError('TOO_LARGE')
    return { attachment, name: name ?? defaultNames[segment.type] }
  }
}
