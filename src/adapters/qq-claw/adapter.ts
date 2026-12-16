import { setTimeout as delay } from 'node:timers/promises'
import type { Adapter, AdapterHost } from '../../core/adapter.ts'
import { QQBotImpl } from './bot.ts'
import { QQApiError, QQClient } from './client.ts'
import { platform, type QQClawConfig, qqClawSchema } from './config.ts'
import { QQEvents } from './events.ts'
import { type GatewayEvents, type OpenSocket, QQGateway } from './gateway.ts'
import { webhook } from './webhook.ts'

export interface QQClawOptions {
  request?: typeof fetch
  openSocket?: OpenSocket
}
function permanent(error: unknown) {
  if (error instanceof QQApiError) {
    if ([100007, 100016, 10004, 401, 11243].includes(error.code))
      return 'QQ 认证失败，请检查 AppID 和 AppSecret'
    if ([4013, 4014].includes(error.code)) return 'QQ 事件订阅无效或未授权，请检查 WebSocket 订阅'
    if (error.status >= 4000 || error.status === 403) return error.message
  }
  if (
    error instanceof Error &&
    'code' in error &&
    ['EADDRINUSE', 'EACCES', 'EADDRNOTAVAIL'].includes(String(error.code))
  )
    return 'QQ Webhook 监听失败，请检查地址和端口'
}
export class QQClawAdapter implements Adapter {
  readonly platform = platform
  readonly #host: AdapterHost
  readonly #options: QQClawOptions
  #config: QQClawConfig
  #running?: { controller: AbortController; done: Promise<void> }
  constructor(config: QQClawConfig, host: AdapterHost, options: QQClawOptions = {}) {
    this.#config = config
    this.#host = host
    this.#options = options
  }
  async start() {
    if (this.#running) return
    const controller = new AbortController()
    const done = this.#run(controller.signal).catch(() => {
      if (controller.signal.aborted) return
      this.#host.connection?.update({ state: 'error', error: 'QQ 连接意外停止' })
      this.#host.logger.error({ platform }, 'QQ 连接意外停止')
    })
    this.#running = { controller, done }
  }
  async stop() {
    const running = this.#running
    if (!running) return
    running.controller.abort()
    await running.done
    if (this.#running === running) this.#running = undefined
  }
  async reconfigure(config: unknown) {
    const next = qqClawSchema.parse(config)
    await this.stop()
    this.#config = next
    await this.start()
  }
  async #run(signal: AbortSignal) {
    const host = this.#host
    const config = this.#config
    const client = new QQClient(config, signal, this.#options.request)
    const bot = new QQBotImpl(config, host, client)
    const events = new QQEvents(bot, host)
    let registered = false
    let failures = 0
    const callbacks: GatewayEvents = {
      ready(user) {
        if (signal.aborted) return
        if (!registered) {
          host.registerBot(bot)
          registered = true
          host.setBotInfo(bot, { connection: config.transport === 'webhook' ? 'QQ Webhook' : 'QQ WebSocket' })
        }
        failures = 0
        bot.setStatus('online', user)
        host.connection?.update({ state: 'online', nextRetryAt: undefined })
      },
      receive(type, data, id) {
        if (!signal.aborted) events.receive(type, data, id)
      },
    }
    const gateway =
      config.transport === 'websocket'
        ? new QQGateway(config, client, host, callbacks, this.#options.openSocket)
        : undefined
    host.connection?.update({ state: 'connecting' })
    try {
      while (!signal.aborted) {
        let retry: number | undefined
        let reason = 'QQ 连接中断，正在重连'
        try {
          if (gateway) {
            const closed = await gateway.connect()
            retry = closed.delay
            reason = `QQ WebSocket 已断开（${closed.code}）`
          } else {
            const user = await client.request('GET', '/users/@me')
            await webhook(config, callbacks, signal, user)
          }
        } catch (error) {
          if (signal.aborted) return
          const failure = permanent(error)
          if (failure) {
            bot.setStatus('offline')
            host.connection?.update({ state: 'error', error: failure, nextRetryAt: undefined })
            host.logger.warn({ platform }, failure)
            return
          }
          if (error instanceof QQApiError) reason = error.message
        }
        signal.throwIfAborted()
        bot.setStatus('offline')
        retry ??= Math.round(
          Math.min(60_000, 1000 * 2 ** Math.min(failures++, 6)) * (0.8 + Math.random() * 0.4),
        )
        host.connection?.update({ state: 'retrying', error: reason, nextRetryAt: Date.now() + retry })
        host.logger.warn({ platform, retryIn: retry }, reason)
        await delay(retry, undefined, { signal })
      }
    } finally {
      if (registered) {
        bot.setStatus('offline')
        host.unregisterBot(bot)
      }
    }
  }
}
