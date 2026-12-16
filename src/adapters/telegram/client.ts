import https from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import { Agent, Dispatcher1Wrapper, EnvHttpProxyAgent } from 'undici'
import { z } from 'zod'
import type { DeliveryCode } from '../../core/delivery.ts'
import { ApiTimeoutError } from '../../core/errors.ts'
import { MediaError, type MediaSourceStream } from '../../core/message/media.ts'
import { limitedBytes } from '../media-source.ts'
import type { TelegramConfig } from './config.ts'

const envelope = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({
    ok: z.literal(false),
    error_code: z.int(),
    description: z.string().optional(),
    parameters: z.object({ retry_after: z.int().nonnegative().optional() }).optional(),
  }),
])
const file = z.object({
  file_path: z.string().regex(/^[\w-]+(?:\/[\w-]+)*\.[\w-]+$/),
  file_size: z.int().nonnegative().optional(),
})

export class TelegramApiError extends Error {
  readonly code: number
  readonly retryAfter?: number
  readonly unchanged: boolean

  constructor(code: number, retryAfter?: number, unchanged = false) {
    const reason =
      code === 409 ? '，请检查 Webhook 或其他长轮询进程' : code === 401 ? '，请检查 Bot Token' : ''
    super(`Telegram API 请求失败（${code}）${reason}`)
    this.name = 'TelegramApiError'
    this.code = code
    this.retryAfter = retryAfter
    this.unchanged = unchanged
  }
}

export function classifySend(error: unknown): { code: DeliveryCode; platformCode: number } | undefined {
  if (!(error instanceof TelegramApiError)) return undefined
  const platformCode = error.code
  if (platformCode === 429) return { code: 'RATE_LIMITED', platformCode }
  if (platformCode === 403) return { code: 'CONVERSATION_UNAVAILABLE', platformCode }
  return { code: platformCode >= 500 ? 'DELIVERY_UNCONFIRMED' : 'DELIVERY_REJECTED', platformCode }
}

type Parameters = Record<string, unknown> | FormData

function pollAgent() {
  // Match Node's opt-in proxy settings, including --use-env-proxy and setGlobalProxyFromEnv().
  const env = https.globalAgent.options.proxyEnv
  if (!env) return new Agent({ connections: 1 })
  try {
    return new EnvHttpProxyAgent({
      connections: 1,
      httpProxy: env.http_proxy ?? env.HTTP_PROXY ?? '',
      httpsProxy: env.https_proxy ?? env.HTTPS_PROXY ?? '',
      noProxy: env.no_proxy ?? env.NO_PROXY ?? '',
    })
  } catch {
    throw new Error('Telegram 长轮询代理配置无效')
  }
}

export class TelegramClient {
  readonly #config: TelegramConfig
  readonly #fetch: typeof fetch
  // Node 26 may queue POST bodies behind a long poll on the same HTTP/2 session.
  // Node 24/25 fetch still uses the v1 dispatcher contract.
  readonly #pollDispatcher = new Dispatcher1Wrapper(pollAgent())
  readonly signal: AbortSignal
  #retryAt = 0

  constructor(config: TelegramConfig, signal: AbortSignal, request = fetch) {
    this.#config = config
    this.#fetch = request
    this.signal = signal
  }

  close() {
    return this.#pollDispatcher.destroy()
  }

  async call(
    method: string,
    params: Parameters | (() => Record<string, unknown>) = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!/^[a-zA-Z][a-zA-Z0-9]+$/.test(method)) throw new TypeError('无效的 Telegram API 方法')
    const polling = method === 'getUpdates'
    const timeout = this.#config.requestTimeout + (polling ? this.#config.pollTimeout * 1000 : 0)
    const cancel = signal ? AbortSignal.any([signal, this.signal]) : this.signal
    const deadline = Date.now() + timeout
    const combined = AbortSignal.any([cancel, AbortSignal.timeout(timeout)])
    const multipart = params instanceof FormData
    const body = multipart ? params : typeof params === 'function' ? params : JSON.stringify(params)
    for (let attempt = 0; ; attempt++) {
      try {
        // Only a confirmed 429 can be retried safely for non-idempotent sends.
        while (!polling && this.#retryAt > Date.now()) {
          if (this.#retryAt >= deadline) throw new TelegramApiError(429, this.#retryAt - Date.now())
          await delay(this.#retryAt - Date.now(), undefined, { signal: combined })
        }
        combined.throwIfAborted()
        const response = await this.#fetch(`https://api.telegram.org/bot${this.#config.token}/${method}`, {
          ...(polling && { dispatcher: this.#pollDispatcher }),
          method: 'POST',
          body: typeof body === 'function' ? JSON.stringify(body()) : body,
          redirect: 'error',
          signal: combined,
          headers: multipart ? undefined : { 'content-type': 'application/json' },
        })
        const bytes = await limitedBytes(response, 16 * 1024 * 1024)
        const result = envelope.safeParse(JSON.parse(bytes.toString('utf8')))
        if (!result.success) throw new Error('无效的 Telegram API 响应')
        if (result.data.ok) return result.data.result
        const failure = result.data
        const retryAfter = (failure.parameters?.retry_after ?? 1) * 1000
        if (failure.error_code === 429 && !polling) {
          this.#retryAt = Math.max(this.#retryAt, Date.now() + retryAfter)
          if (attempt < 2 && this.#retryAt < deadline) continue
        }
        throw new TelegramApiError(
          failure.error_code,
          failure.error_code === 429 ? retryAfter : undefined,
          failure.error_code === 400 && failure.description?.includes('message is not modified'),
        )
      } catch (error) {
        cancel.throwIfAborted()
        if (error instanceof TelegramApiError) throw error
        if (combined.aborted) throw new ApiTimeoutError(method, timeout)
        // Both the URL and native network errors can contain the Bot Token.
        throw new Error('Telegram 请求失败，请检查网络和 API 响应')
      }
    }
  }

  async openFile(id: string, signal: AbortSignal, maxBytes: number): Promise<MediaSourceStream> {
    const combined = AbortSignal.any([this.signal, signal])
    try {
      const info = file.parse(await this.call('getFile', { file_id: id }, combined))
      if (info.file_size !== undefined && info.file_size > maxBytes) throw new MediaError('TOO_LARGE')
      const response = await this.#fetch(
        `https://api.telegram.org/file/bot${this.#config.token}/${info.file_path}`,
        {
          method: 'GET',
          redirect: 'error',
          signal: combined,
        },
      )
      const size = Number(response.headers.get('content-length') ?? info.file_size)
      if (!response.ok || !response.body || size > maxBytes) {
        await response.body?.cancel()
        throw new MediaError(size > maxBytes ? 'TOO_LARGE' : 'DOWNLOAD_FAILED')
      }
      const reader = response.body.getReader()
      let closed = false
      const close = async () => {
        if (closed) return
        closed = true
        try {
          await reader.cancel()
        } catch {
          if (!combined.aborted) throw new MediaError('DOWNLOAD_FAILED')
        } finally {
          reader.releaseLock()
        }
      }
      const chunks = (async function* () {
        let received = 0
        try {
          while (!closed) {
            combined.throwIfAborted()
            const next = await reader.read()
            if (next.done) return
            received += next.value.length
            if (received > maxBytes) throw new MediaError('TOO_LARGE')
            yield next.value
          }
        } catch (error) {
          combined.throwIfAborted()
          throw error instanceof MediaError ? error : new MediaError('DOWNLOAD_FAILED')
        } finally {
          await close()
        }
      })()
      return { chunks, close, ...(Number.isSafeInteger(size) && size >= 0 && { size }) }
    } catch (error) {
      combined.throwIfAborted()
      if (error instanceof MediaError) throw error
      if (error instanceof ApiTimeoutError) throw new MediaError('TIMEOUT')
      throw new MediaError('DOWNLOAD_FAILED')
    }
  }
}
