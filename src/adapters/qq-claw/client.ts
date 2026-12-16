import { z } from 'zod'
import type { DeliveryCode } from '../../core/delivery.ts'
import { ApiTimeoutError } from '../../core/errors.ts'
import { limitedBytes } from '../media-source.ts'
import type { QQClawConfig } from './config.ts'

const tokenResponse = z.object({ access_token: z.string().min(1), expires_in: z.coerce.number().positive() })
const envelope = z.object({ code: z.number().optional(), err_code: z.number().optional() })
const endpoint = 'https://api.bot.qq.com'

export class QQApiError extends Error {
  readonly status: number
  readonly code: number
  constructor(status: number, code = status) {
    super(`QQ 机器人接口请求失败（HTTP ${status}，错误码 ${code}）`)
    this.name = 'QQApiError'
    this.status = status
    this.code = code
  }
}

export function classifySend(error: unknown): { code: DeliveryCode; platformCode: number } | undefined {
  if (!(error instanceof QQApiError)) return
  const platformCode = error.code
  if (error.status === 429 || [50002, 40034100, 40034122, 40034128].includes(platformCode))
    return { code: 'RATE_LIMITED', platformCode }
  if (
    error.status === 403 ||
    [40034101, 40034105, 40054002, 40054003, 40054004, 40054013].includes(platformCode)
  )
    return { code: 'CONVERSATION_UNAVAILABLE', platformCode }
  return {
    code: error.status >= 500 || platformCode >= 50000000 ? 'DELIVERY_UNCONFIRMED' : 'DELIVERY_REJECTED',
    platformCode,
  }
}

export class QQClient {
  readonly signal: AbortSignal
  readonly #config: QQClawConfig
  readonly #fetch: typeof fetch
  #cached?: { token: string; expires: number }
  #refresh?: Promise<string>

  constructor(config: QQClawConfig, signal: AbortSignal, request = fetch) {
    this.#config = config
    this.signal = signal
    this.#fetch = request
  }
  invalidate() {
    this.#cached = undefined
  }

  token(): Promise<string> {
    this.signal.throwIfAborted()
    if (this.#cached && this.#cached.expires > Date.now()) return Promise.resolve(this.#cached.token)
    this.#refresh ??= this.#authorize().finally(() => {
      this.#refresh = undefined
    })
    return this.#refresh
  }
  async #authorize() {
    const start = Date.now()
    const { appId, appSecret } = this.#config
    const data = await this.#http(
      'POST',
      '/app/getAppAccessToken',
      { appId, clientSecret: appSecret },
      this.signal,
    )
    const parsed = tokenResponse.safeParse(data)
    if (!parsed.success) throw new Error('QQ 访问凭证响应无效')
    const { access_token: token, expires_in } = parsed.data
    this.#cached = { token, expires: start + (expires_in - Math.min(60, expires_in / 10)) * 1000 }
    return token
  }

  async request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
    const cancel = signal ? AbortSignal.any([this.signal, signal]) : this.signal
    cancel.throwIfAborted()
    const token = await this.token()
    try {
      return await this.#http(method, path, body, cancel, token)
    } catch (error) {
      // Only an explicit authentication rejection permits replay of a send.
      if (!(error instanceof QQApiError) || (error.status !== 401 && error.code !== 11243)) throw error
      cancel.throwIfAborted()
      if (this.#cached?.token === token) this.invalidate()
      return this.#http(method, path, body, cancel, await this.token())
    }
  }

  async #http(method: string, path: string, body: unknown, cancel: AbortSignal, token?: string) {
    const timeout = this.#config.requestTimeout
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(timeout)])
    const multipart = body instanceof FormData
    const headers = new Headers()
    if (token) headers.set('authorization', `QQBot ${token}`)
    if (!multipart) headers.set('content-type', 'application/json; charset=utf-8')
    try {
      const response = await this.#fetch(endpoint + path, {
        method,
        signal,
        redirect: 'error',
        headers,
        body: multipart ? body : JSON.stringify(body),
      })
      const bytes = await limitedBytes(response, 16 * 1024 * 1024)
      if (!bytes.length && response.ok) return undefined
      let data: unknown
      try {
        data = JSON.parse(bytes.toString('utf8'))
      } catch {
        if (!response.ok) throw new QQApiError(response.status)
        throw new Error('QQ 接口响应格式无效')
      }
      const meta = envelope.safeParse(data).data
      const code = meta?.err_code || meta?.code
      if (!response.ok || code) throw new QQApiError(response.status, code || response.status)
      return data
    } catch (error) {
      cancel.throwIfAborted()
      if (signal.aborted) throw new ApiTimeoutError('QQ API', timeout)
      if (error instanceof QQApiError) throw error
      throw new Error('QQ 接口请求失败，请检查网络和响应格式')
    }
  }
}
