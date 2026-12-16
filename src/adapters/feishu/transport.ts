import { AsyncLocalStorage } from 'node:async_hooks'
import {
  Client,
  Domain,
  defaultHttpInstance,
  EventDispatcher,
  type HttpInstance,
  type HttpRequestOptions,
  LoggerLevel,
  type Logger as SDKLogger,
  WSClient,
} from '@larksuiteoapi/node-sdk'
import type { Logger } from 'pino'
import { MediaError } from '../../core/message/index.ts'
import type { MediaSourceStream } from '../../core/message/media.ts'
import { redactText } from '../../core/utils/redact.ts'
import type { FeishuAccountConfig, FeishuConfig } from './config.ts'

export type FeishuEventHandlers = Record<string, (event: unknown) => Promise<unknown>>
export interface FeishuLifecycle {
  ready(): void
  reconnecting(): void
  error(error: unknown): void
}
export interface FeishuRequest {
  data?: Record<string, unknown>
  params?: Record<string, string | number>
}
export type FeishuUploadKind = 'image' | 'file' | 'audio' | 'video'
/** Injectable SDK boundary; protocol payloads are validated by the adapter. */
export interface FeishuTransport {
  request(method: string, path: string, input?: FeishuRequest): Promise<unknown>
  upload(type: FeishuUploadKind, content: Buffer, name: string): Promise<unknown>
  download(
    messageId: string,
    key: string,
    type: 'image' | 'file',
    signal?: AbortSignal,
    maxBytes?: number,
  ): Promise<Buffer>
  openDownload?(
    messageId: string,
    key: string,
    type: 'image' | 'file',
    signal?: AbortSignal,
    maxBytes?: number,
  ): Promise<MediaSourceStream>
  withSignal?<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T>
  start(handlers: FeishuEventHandlers): Promise<void>
  close(): void
}

export class SDKTransport implements FeishuTransport {
  private readonly client: Client
  private readonly ws: WSClient
  private readonly config: FeishuConfig
  private readonly sdkLogger: SDKLogger
  private readonly controller = new AbortController()
  private readonly requestSignal = new AsyncLocalStorage<AbortSignal>()

  constructor(
    account: FeishuAccountConfig,
    config: FeishuConfig,
    lifecycle: FeishuLifecycle,
    logger: Logger,
  ) {
    this.config = config
    const report = (...items: unknown[]) =>
      logger.warn(
        {
          platform: 'feishu',
          appId: account.appId,
          reason: redactText(
            items
              .map((item) =>
                item instanceof Error ? item.message : typeof item === 'string' ? item : '[SDK detail]',
              )
              .join(' '),
            account,
          ),
        },
        'Feishu SDK',
      )
    const sdkLogger = { error: report, warn: report, info() {}, debug() {}, trace() {} }
    this.sdkLogger = sdkLogger
    const signal = this.controller.signal
    const requestSignal = this.requestSignal
    // The SDK HTTP boundary returns decoded bodies; callers validate their API envelopes.
    function request<T = unknown, R = T, D = unknown>(options: HttpRequestOptions<D>): Promise<R>
    function request(options: HttpRequestOptions<unknown>): Promise<unknown> {
      return defaultHttpInstance.request({
        ...options,
        timeout: config.apiTimeout,
        signal: requestSignal.getStore()
          ? AbortSignal.any([signal, requestSignal.getStore() as AbortSignal])
          : signal,
        maxContentLength: config.mediaMaxBytes,
        maxBodyLength: config.mediaMaxBytes + 65536,
      })
    }
    const http: HttpInstance = {
      request,
      get: (url, options) => request({ ...options, url, method: 'GET' }),
      delete: (url, options) => request({ ...options, url, method: 'DELETE' }),
      head: (url, options) => request({ ...options, url, method: 'HEAD' }),
      options: (url, options) => request({ ...options, url, method: 'OPTIONS' }),
      post: (url, data, options) => request({ ...options, url, data, method: 'POST' }),
      put: (url, data, options) => request({ ...options, url, data, method: 'PUT' }),
      patch: (url, data, options) => request({ ...options, url, data, method: 'PATCH' }),
    }
    const base = {
      ...account,
      domain: Domain.Feishu,
      logger: sdkLogger,
      loggerLevel: LoggerLevel.warn,
      httpInstance: http,
    }
    this.client = new Client(base)
    this.ws = new WSClient({
      ...base,
      handshakeTimeoutMs: config.apiTimeout,
      onReady: lifecycle.ready,
      onReconnected: lifecycle.ready,
      onReconnecting: lifecycle.reconnecting,
      onError: lifecycle.error,
    })
  }

  request(method: string, path: string, input: FeishuRequest = {}): Promise<unknown> {
    return this.client.request<unknown>({ method, url: `https://open.feishu.cn/open-apis${path}`, ...input })
  }

  upload(type: FeishuUploadKind, content: Buffer, name: string): Promise<unknown> {
    return type === 'image'
      ? this.client.im.image.create({ data: { image_type: 'message', image: content } })
      : this.client.im.file.create({
          data: {
            file_type: type === 'audio' ? 'opus' : type === 'video' ? 'mp4' : 'stream',
            file_name: name,
            file: content,
          },
        })
  }

  async download(
    messageId: string,
    key: string,
    type: 'image' | 'file',
    operationSignal?: AbortSignal,
    requestedMaxBytes = this.config.mediaMaxBytes,
  ): Promise<Buffer> {
    const source = await this.openDownload(messageId, key, type, operationSignal, requestedMaxBytes)
    const chunks: Buffer[] = []
    let size = 0
    try {
      for await (const chunk of source.chunks) {
        const bytes = Buffer.from(chunk)
        size += bytes.length
        chunks.push(bytes)
      }
      return Buffer.concat(chunks, size)
    } finally {
      await source.close()
    }
  }

  async openDownload(
    messageId: string,
    key: string,
    type: 'image' | 'file',
    operationSignal?: AbortSignal,
    requestedMaxBytes = this.config.mediaMaxBytes,
  ): Promise<MediaSourceStream> {
    const signals = [
      this.controller.signal,
      AbortSignal.timeout(this.config.apiTimeout),
      ...(operationSignal === undefined ? [] : [operationSignal]),
    ]
    const signal = AbortSignal.any(signals)
    return this.requestSignal.run(signal, async () => {
      signal.throwIfAborted()
      const result = await this.client.im.messageResource.get({
        path: { message_id: messageId, file_key: key },
        params: { type },
      })
      const stream = result.getReadableStream()
      const abort = () =>
        stream.destroy(
          signal.reason instanceof Error
            ? signal.reason
            : new DOMException('Resource download aborted', 'AbortError'),
        )
      signal.addEventListener('abort', abort, { once: true })
      let size = 0
      let closed = false
      const limit = Math.min(this.config.mediaMaxBytes, requestedMaxBytes)
      const close = async (): Promise<void> => {
        if (closed) return
        closed = true
        signal.removeEventListener('abort', abort)
        stream.destroy()
      }
      const chunks = (async function* (): AsyncGenerator<Uint8Array> {
        try {
          signal.throwIfAborted()
          for await (const chunk of stream) {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            size += bytes.length
            if (size > limit) throw new MediaError('TOO_LARGE')
            yield bytes
          }
        } finally {
          await close()
        }
      })()
      try {
        signal.throwIfAborted()
      } catch (error) {
        await close()
        throw error
      }
      return { chunks, close }
    })
  }

  withSignal<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    return this.requestSignal.run(signal, work)
  }

  async start(handlers: FeishuEventHandlers): Promise<void> {
    await this.ws.start({
      eventDispatcher: new EventDispatcher({
        logger: this.sdkLogger,
        loggerLevel: LoggerLevel.error,
      }).register(handlers),
    })
  }

  close(): void {
    this.controller.abort()
    this.ws.close({ force: true })
  }
}
