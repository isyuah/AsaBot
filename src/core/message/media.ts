import { createHash, randomUUID } from 'node:crypto'
import { basename, win32 } from 'node:path'
import type { Bot, MessageInfo, MessageThread } from '../bot.ts'
import { UnsupportedError } from '../errors.ts'
import type { KnownSegment, Message, Segment } from './types.ts'

export type MediaKind = 'image' | 'audio' | 'video' | 'file'
export type MediaSegment = Extract<KnownSegment, { type: MediaKind }>
export type MediaSourceName = 'message' | 'reply'
export type MediaFormat = 'original' | 'wav'

export interface MediaReadOptions {
  signal?: AbortSignal
  timeout?: number
  maxBytes?: number
  format?: MediaFormat
}

export interface MediaListOptions {
  source?: MediaSourceName | 'all'
  kind?: MediaKind
  signal?: AbortSignal
}

export interface MediaRef {
  readonly id: string
  readonly kind: MediaKind
  readonly source: MediaSourceName
  readonly messageId: string
  readonly name?: string
  readonly size?: number
  readonly mediaType?: string
  readonly expiresAt?: number
}

export interface MediaReadResult {
  readonly data: Buffer
  readonly size: number
  readonly mediaType: string
  readonly name?: string
  readonly width?: number
  readonly height?: number
  readonly durationMs?: number
}

export interface MediaStream extends Omit<MediaReadResult, 'data' | 'size'> {
  readonly size?: number
  readonly chunks: AsyncIterable<Uint8Array>
  close(): Promise<void>
}

export interface MediaSession {
  list(options?: MediaListOptions): Promise<readonly MediaRef[]>
  read(source: MediaRef | Segment, options?: MediaReadOptions): Promise<MediaReadResult>
  open(source: MediaRef | Segment, options?: MediaReadOptions): Promise<MediaStream>
}

export interface MediaReadSource {
  readonly messageId: string
  readonly segment: MediaSegment
}

export interface MediaSourceStream {
  readonly chunks: AsyncIterable<Uint8Array>
  readonly size?: number
  readonly mediaType?: string
  close(): Promise<void>
}

export interface MediaSourceReader {
  read(
    source: MediaReadSource,
    options: Required<Pick<MediaReadOptions, 'format' | 'maxBytes' | 'signal'>>,
  ): Promise<Buffer>
  open?(
    source: MediaReadSource,
    options: Required<Pick<MediaReadOptions, 'format' | 'maxBytes' | 'signal'>>,
  ): Promise<MediaSourceStream>
}
export type MediaMessageResolver = (
  messageId: string,
  signal: AbortSignal,
) => Promise<MediaMessageInfo | undefined>

export type MediaErrorCode =
  | 'UNSUPPORTED'
  | 'INVALID_REF'
  | 'EXPIRED'
  | 'UNAVAILABLE'
  | 'TOO_LARGE'
  | 'TIMEOUT'
  | 'DECODE_FAILED'
  | 'DOWNLOAD_FAILED'

const errorMessages: Record<MediaErrorCode, string> = {
  UNSUPPORTED: '当前机器人不支持读取此类媒体',
  INVALID_REF: '媒体引用无效或不属于当前会话',
  EXPIRED: '媒体引用已过期',
  UNAVAILABLE: '原消息或媒体来源当前不可用',
  TOO_LARGE: '媒体超过大小限制',
  TIMEOUT: '读取媒体超时',
  DECODE_FAILED: '媒体解密或格式转换失败',
  DOWNLOAD_FAILED: '媒体下载失败',
}

export class MediaError extends Error {
  readonly code: MediaErrorCode

  constructor(code: MediaErrorCode) {
    super(errorMessages[code])
    this.name = 'MediaError'
    this.code = code
  }
}

interface SessionMediaInput {
  bot: Bot
  message: Message
  messageId: string
  messageType: 'private' | 'group'
  userId: string
  groupId?: string
  conversationId?: string
  thread?: MessageThread
  mediaReader?: MediaSourceReader
  mediaMessageResolver?: MediaMessageResolver
}

export interface MediaMessageInfo extends MessageInfo {
  conversationId?: string
}

interface MediaSource {
  key: string
  messageId: string
  segment: MediaSegment
  source: MediaSourceName
}

interface SharedRead {
  controller: AbortController
  promise: Promise<Buffer>
  waiters: number
  done: boolean
}

const defaultTimeout = 30_000
const defaultMaxBytes = 20 * 1024 * 1024
const maxChunkBytes = 64 * 1024
const mediaKinds = ['image', 'audio', 'video', 'file'] as const

function mediaSegment(segment: Segment): segment is MediaSegment {
  return mediaKinds.some((kind) => segment.type === kind)
}

function segmentMetadata(segment: MediaSegment): Pick<MediaRef, 'name' | 'size' | 'mediaType' | 'expiresAt'> {
  const data = segment.data
  const size =
    'size' in data && typeof data.size === 'number' && Number.isSafeInteger(data.size) && data.size >= 0
      ? data.size
      : undefined
  const mediaType =
    'mime_type' in data && typeof data.mime_type === 'string'
      ? data.mime_type
      : 'content_type' in data && typeof data.content_type === 'string'
        ? data.content_type
        : undefined
  const expiresAt =
    'expires_at' in data && typeof data.expires_at === 'number' && Number.isFinite(data.expires_at)
      ? data.expires_at
      : undefined
  const name = 'name' in data && typeof data.name === 'string' ? safeMediaName(data.name) : undefined
  return {
    ...(name === undefined ? {} : { name }),
    ...(size === undefined ? {} : { size }),
    ...(mediaType === undefined ? {} : { mediaType }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  }
}

function safeMediaName(value: string): string | undefined {
  const name = win32
    .basename(basename(value))
    .replace(/[\r\n]/g, '')
    .replaceAll('\0', '')
    .trim()
    .slice(0, 255)
  return name && name !== '.' && name !== '..' ? name : undefined
}

function safeMediaType(value: string | undefined): string | undefined {
  return value && /^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+$/.test(value) ? value.toLowerCase() : undefined
}

function detectMediaType(bytes: Buffer, declared: string | undefined): string {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
    return 'image/png'
  if (bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg'
  const prefix = bytes.toString('ascii', 0, 12)
  if (/^GIF8[79]a/.test(prefix)) return 'image/gif'
  if (prefix.startsWith('RIFF') && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (prefix.startsWith('%PDF-')) return 'application/pdf'
  if (bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp') return 'video/mp4'
  if (prefix.startsWith('ID3')) return 'audio/mpeg'
  if (prefix.startsWith('OggS')) return 'audio/ogg'
  if (prefix.startsWith('RIFF') && bytes.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav'
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('hex') === '504b0304') return 'application/zip'
  return safeMediaType(declared) ?? 'application/octet-stream'
}

function bufferMetadata(source: MediaSource, bytes: Buffer): MediaReadResult {
  const metadata = segmentMetadata(source.segment)
  return {
    data: Buffer.from(bytes),
    size: bytes.length,
    mediaType: detectMediaType(bytes, metadata.mediaType),
    ...(metadata.name === undefined ? {} : { name: metadata.name }),
  }
}

function sameConversation(input: SessionMediaInput, info: MediaMessageInfo, refMessageId: string): boolean {
  if (info.messageId !== refMessageId || info.messageType !== input.messageType) return false
  if (input.messageType === 'group' && info.groupId !== input.groupId) return false
  if (input.messageType === 'private') {
    const conversationId = info.conversationId
    const expectedConversationId = input.conversationId ?? input.userId
    if (conversationId !== undefined && conversationId !== expectedConversationId) return false
    if (conversationId === undefined && info.userId !== input.userId && info.userId !== input.bot.selfId)
      return false
  }
  if (input.thread) {
    if (info.messageId !== input.thread.rootMessageId && info.thread?.id !== input.thread.id) return false
  } else if (info.thread !== undefined) {
    return false
  }
  return true
}

function sourceKey(source: MediaSource): string {
  const file = source.segment.data.file
  return createHash('sha256')
    .update(JSON.stringify([source.messageId, source.segment.type, file]))
    .digest('hex')
}

function isTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'TimeoutError' || error.name === 'ApiTimeoutError') return true
  return error.name === 'FeishuRequestError' && 'timeout' in error && error.timeout === true
}

function raceWithSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function optionsForRead(
  options: MediaReadOptions = {},
): Required<Pick<MediaReadOptions, 'format' | 'maxBytes' | 'timeout'>> {
  const timeout = options.timeout ?? defaultTimeout
  const requestedMax = options.maxBytes ?? defaultMaxBytes
  if (!Number.isSafeInteger(timeout) || timeout < 1) throw new RangeError('媒体 timeout 必须是正整数毫秒')
  if (!Number.isSafeInteger(requestedMax) || requestedMax < 1)
    throw new RangeError('媒体 maxBytes 必须是正整数')
  if (options.format !== undefined && options.format !== 'original' && options.format !== 'wav')
    throw new TypeError('不支持的媒体格式')
  return {
    format: options.format ?? 'original',
    maxBytes: Math.min(requestedMax, defaultMaxBytes),
    timeout,
  }
}

export function createSessionMedia(input: SessionMediaInput, mediaReader?: MediaSourceReader): MediaSession {
  const reader = mediaReader ?? input.mediaReader
  const sources = new WeakMap<object, MediaSource>()
  const refs = new WeakMap<MediaRef, MediaSource>()
  const sharedReads = new Map<string, SharedRead>()
  const resolvedReplies = new Map<string, Promise<MediaMessageInfo | undefined>>()
  const currentSources = input.message.flatMap((segment, index) =>
    mediaSegment(segment)
      ? [{ key: `message:${index}`, messageId: input.messageId, segment, source: 'message' as const }]
      : [],
  )
  for (const source of currentSources) sources.set(source.segment, source)

  async function resolveReply(
    messageId: string,
    signal?: AbortSignal,
  ): Promise<MediaMessageInfo | undefined> {
    let pending = resolvedReplies.get(messageId)
    if (!pending) {
      pending = (async () => {
        if (signal?.aborted) throw signal.reason
        if (!input.bot.capabilities.actions.includes('getMessage')) return undefined
        const deadline = AbortSignal.timeout(defaultTimeout)
        const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
        try {
          combined.throwIfAborted()
          const request = input.mediaMessageResolver
            ? input.mediaMessageResolver(messageId, combined)
            : input.bot.getMessage(messageId)
          const info = await raceWithSignal(Promise.resolve(request), combined)
          return info && sameConversation(input, info, messageId) ? info : undefined
        } catch (error) {
          if (signal?.aborted) throw signal.reason
          if (deadline.aborted) throw new MediaError('TIMEOUT')
          if (isTimeout(error)) throw new MediaError('TIMEOUT')
          if (error instanceof UnsupportedError) return undefined
          return undefined
        }
      })()
      resolvedReplies.set(messageId, pending)
      void pending.catch(() => {
        if (resolvedReplies.get(messageId) === pending) resolvedReplies.delete(messageId)
      })
    }
    const info = await pending
    if (signal?.aborted) throw signal.reason
    if (info === undefined && resolvedReplies.get(messageId) === pending) resolvedReplies.delete(messageId)
    return info
  }

  function referencesFor(message: Message, messageId: string, source: MediaSourceName): MediaSource[] {
    return message.flatMap((segment, index) =>
      mediaSegment(segment) ? [{ key: `${source}:${messageId}:${index}`, messageId, segment, source }] : [],
    )
  }

  async function replySources(signal?: AbortSignal): Promise<MediaSource[]> {
    const result: MediaSource[] = []
    for (const segment of input.message) {
      signal?.throwIfAborted()
      if (segment.type !== 'reply' || typeof segment.data.id !== 'string') continue
      const messageId = segment.data.id
      const embedded = segment.data.message
      if (Array.isArray(embedded)) {
        result.push(...referencesFor(embedded as Message, messageId, 'reply'))
        continue
      }
      const info = await resolveReply(messageId, signal)
      if (info === undefined) throw new MediaError('UNAVAILABLE')
      result.push(...referencesFor(info.message, messageId, 'reply'))
    }
    return result
  }

  function register(sourcesToRegister: MediaSource[]): readonly MediaRef[] {
    return Object.freeze(
      sourcesToRegister.map((source) => {
        const ref: MediaRef = Object.freeze({
          id: randomUUID(),
          kind: source.segment.type,
          source: source.source,
          messageId: source.messageId,
          ...segmentMetadata(source.segment),
        })
        refs.set(ref, source)
        return ref
      }),
    )
  }

  function sourceFor(source: MediaRef | Segment): MediaSource {
    const registered =
      typeof source === 'object' && source !== null && 'id' in source
        ? refs.get(source as MediaRef)
        : typeof source === 'object' && source !== null
          ? sources.get(source)
          : undefined
    if (registered === undefined) throw new MediaError('INVALID_REF')
    return registered
  }

  function sharedRead(
    source: MediaSource,
    readOptions: Required<Pick<MediaReadOptions, 'format' | 'maxBytes' | 'timeout'>>,
  ): SharedRead {
    const key = JSON.stringify([
      sourceKey(source),
      readOptions.format,
      readOptions.maxBytes,
      readOptions.timeout,
    ])
    const existing = sharedReads.get(key)
    if (existing) return existing
    if (!reader) throw new MediaError('UNSUPPORTED')
    if (
      readOptions.format === 'wav' &&
      (source.segment.type !== 'audio' || !input.bot.capabilities.actions.includes('media.wav'))
    )
      throw new MediaError('UNSUPPORTED')

    const controller = new AbortController()
    const deadline = AbortSignal.timeout(readOptions.timeout)
    const operationSignal = AbortSignal.any([controller.signal, deadline])
    const work = Promise.resolve().then(() => {
      operationSignal.throwIfAborted()
      return reader.read(source, {
        ...readOptions,
        signal: operationSignal,
      })
    })
    const promise = raceWithSignal(work, operationSignal)
      .then((bytes) => {
        if (!Buffer.isBuffer(bytes)) throw new MediaError('DOWNLOAD_FAILED')
        if (bytes.length > readOptions.maxBytes) throw new MediaError('TOO_LARGE')
        if (readOptions.format === 'wav' && bytes.toString('ascii', 0, 4) !== 'RIFF')
          throw new MediaError('DECODE_FAILED')
        return bytes
      })
      .catch((error: unknown) => {
        if (deadline.aborted) throw new MediaError('TIMEOUT')
        if (controller.signal.aborted) throw controller.signal.reason
        if (error instanceof MediaError) throw error
        if (isTimeout(error)) throw new MediaError('TIMEOUT')
        throw new MediaError('DOWNLOAD_FAILED')
      })
    const shared: SharedRead = { controller, promise, waiters: 0, done: false }
    sharedReads.set(key, shared)
    void promise.then(
      () => {
        shared.done = true
        if (sharedReads.get(key) === shared) sharedReads.delete(key)
      },
      () => {
        shared.done = true
        if (sharedReads.get(key) === shared) sharedReads.delete(key)
      },
    )
    return shared
  }

  function consume(shared: SharedRead, signal?: AbortSignal): Promise<Buffer> {
    shared.waiters += 1
    return new Promise((resolve, reject) => {
      let settled = false
      const release = (): void => {
        if (signal) signal.removeEventListener('abort', onAbort)
        shared.waiters -= 1
        if (shared.waiters === 0 && !shared.done)
          shared.controller.abort(new DOMException('No media readers remain', 'AbortError'))
      }
      const finish = (complete: () => void): void => {
        if (settled) return
        settled = true
        release()
        complete()
      }
      const onAbort = (): void => finish(() => reject(signal?.reason))
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
      shared.promise.then(
        (bytes) => finish(() => resolve(Buffer.from(bytes))),
        (error: unknown) => finish(() => reject(error)),
      )
    })
  }

  async function read(
    sourceInput: MediaRef | Segment,
    options: MediaReadOptions = {},
  ): Promise<MediaReadResult> {
    const source = sourceFor(sourceInput)
    const readOptions = optionsForRead(options)
    options.signal?.throwIfAborted()
    const bytes = await consume(sharedRead(source, readOptions), options.signal)
    return bufferMetadata(source, bytes)
  }

  async function open(sourceInput: MediaRef | Segment, options: MediaReadOptions = {}): Promise<MediaStream> {
    const source = sourceFor(sourceInput)
    const readOptions = optionsForRead(options)
    if (reader?.open) {
      const controller = new AbortController()
      const deadline = AbortSignal.timeout(readOptions.timeout)
      const signal = AbortSignal.any([
        controller.signal,
        deadline,
        ...(options.signal === undefined ? [] : [options.signal]),
      ])
      let sourceStream: MediaSourceStream
      try {
        signal.throwIfAborted()
        sourceStream = await raceWithSignal(
          Promise.resolve(
            reader.open(source, {
              format: readOptions.format,
              maxBytes: readOptions.maxBytes,
              signal,
            }),
          ),
          signal,
        )
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason
        if (deadline.aborted || isTimeout(error)) throw new MediaError('TIMEOUT')
        if (error instanceof MediaError) throw error
        throw new MediaError('DOWNLOAD_FAILED')
      }

      let closed = false
      let size = 0
      let wavHeader = Buffer.alloc(0)
      let wavValidated = readOptions.format !== 'wav'
      const close = async (): Promise<void> => {
        if (closed) return
        closed = true
        controller.abort(new DOMException('Media stream closed', 'AbortError'))
        await sourceStream.close()
      }
      const chunks = (async function* (): AsyncGenerator<Uint8Array> {
        try {
          for await (const chunk of sourceStream.chunks) {
            signal.throwIfAborted()
            const bytes = Buffer.from(chunk)
            size += bytes.length
            if (size > readOptions.maxBytes) throw new MediaError('TOO_LARGE')
            if (!wavValidated) {
              const needed = 4 - wavHeader.length
              wavHeader = Buffer.concat([wavHeader, bytes.subarray(0, needed)])
              if (wavHeader.length < 4) continue
              if (wavHeader.toString('ascii', 0, 4) !== 'RIFF') throw new MediaError('DECODE_FAILED')
              wavValidated = true
              const remainder = bytes.subarray(needed)
              yield Buffer.concat([wavHeader, remainder])
              continue
            }
            yield bytes
          }
          if (!wavValidated) throw new MediaError('DECODE_FAILED')
        } catch (error) {
          if (closed) return
          if (options.signal?.aborted) throw options.signal.reason
          if (deadline.aborted || isTimeout(error)) throw new MediaError('TIMEOUT')
          if (error instanceof MediaError) throw error
          throw new MediaError('DOWNLOAD_FAILED')
        } finally {
          await close()
        }
      })()
      const metadata = segmentMetadata(source.segment)
      return {
        ...(sourceStream.size === undefined && metadata.size === undefined
          ? {}
          : { size: sourceStream.size ?? metadata.size }),
        mediaType:
          safeMediaType(sourceStream.mediaType) ??
          safeMediaType(metadata.mediaType) ??
          (readOptions.format === 'wav' ? 'audio/wav' : 'application/octet-stream'),
        ...(metadata.name === undefined ? {} : { name: metadata.name }),
        chunks,
        close,
      }
    }
    const result = await read(sourceInput, options)
    let bytes: Buffer | undefined = result.data
    let closed = false
    const signal = options.signal
    const close = async (): Promise<void> => {
      if (closed) return
      closed = true
      bytes = undefined
    }
    const chunks = (async function* (): AsyncGenerator<Uint8Array> {
      try {
        while (bytes && !closed) {
          signal?.throwIfAborted()
          const part = bytes.subarray(0, maxChunkBytes)
          bytes = bytes.subarray(part.length)
          yield Buffer.from(part)
        }
      } finally {
        await close()
      }
    })()
    return {
      size: result.size,
      mediaType: result.mediaType,
      ...(result.name === undefined ? {} : { name: result.name }),
      ...(result.width === undefined ? {} : { width: result.width }),
      ...(result.height === undefined ? {} : { height: result.height }),
      ...(result.durationMs === undefined ? {} : { durationMs: result.durationMs }),
      chunks,
      close,
    }
  }

  return {
    async list(options: MediaListOptions = {}): Promise<readonly MediaRef[]> {
      const signal = options.signal
      signal?.throwIfAborted()
      const source = options.source ?? 'message'
      if (source !== 'message' && source !== 'reply' && source !== 'all')
        throw new TypeError('媒体 source 必须是 message、reply 或 all')
      if (options.kind !== undefined && !mediaKinds.includes(options.kind))
        throw new TypeError('不支持的媒体 kind')
      const result: MediaSource[] = source === 'message' ? [...currentSources] : []
      if (source === 'reply' || source === 'all') result.push(...(await replySources(signal)))
      const filtered = options.kind ? result.filter((item) => item.segment.type === options.kind) : result
      return register(filtered)
    },
    read,
    open,
  }
}
