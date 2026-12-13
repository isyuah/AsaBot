import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { Adapter, AdapterHost } from '../../core/adapter.ts'
import { createSession } from '../../core/event/index.ts'
import { TelegramBotImpl } from './bot.ts'
import { TelegramApiError, TelegramClient } from './client.ts'
import { accountId, platform, type TelegramConfig, telegramSchema } from './config.ts'
import {
  callbackSchema,
  incoming,
  messageKey,
  messageSchema,
  nameOf,
  selfSchema,
  type TelegramSelf,
  threadOf,
} from './incoming.ts'

const updates = z.array(
  z.object({
    update_id: z.int().nonnegative(),
    message: z.unknown().optional(),
    channel_post: z.unknown().optional(),
    callback_query: z.unknown().optional(),
  }),
)
const cursor = z.int().nonnegative().optional()

export class TelegramAdapter implements Adapter {
  readonly platform = platform
  readonly #host: AdapterHost
  readonly #request: typeof fetch
  #config: TelegramConfig
  #running?: { shutdown: AbortController; done: Promise<void> }

  constructor(config: TelegramConfig, host: AdapterHost, request = fetch) {
    this.#config = config
    this.#host = host
    this.#request = request
  }

  async start() {
    if (this.#running) return
    const shutdown = new AbortController()
    const client = new TelegramClient(this.#config, shutdown.signal, this.#request)
    const done = this.#poll(client).catch((error: unknown) => {
      if (shutdown.signal.aborted) return
      this.#host.logger.error({ err: error, platform }, 'Telegram 长轮询停止')
      this.#host.connection?.update({
        state: 'error',
        error: 'Telegram 长轮询停止，请检查连接',
        nextRetryAt: undefined,
      })
    })
    this.#running = { shutdown, done }
  }

  async stop() {
    const running = this.#running
    if (!running) return
    running.shutdown.abort()
    await running.done
    if (this.#running === running) this.#running = undefined
  }

  async reconfigure(config: unknown) {
    const next = telegramSchema.parse(config)
    await this.stop()
    this.#config = next
    await this.start()
  }

  async #poll(client: TelegramClient) {
    const { signal } = client
    const { connection, logger } = this.#host
    const selfId = accountId(this.#config)
    const key = `telegram.offset.${selfId}`
    let offset: number | undefined
    let expiresAt = 0
    let current: { bot: TelegramBotImpl; self: TelegramSelf } | undefined
    let attempts = 0
    connection?.update({ state: 'connecting' })
    try {
      while (!signal.aborted) {
        try {
          if (!current) {
            const self = selfSchema.parse(await client.call('getMe'))
            signal.throwIfAborted()
            if (String(self.id) !== selfId) throw new TelegramApiError(401)
            const bot = new TelegramBotImpl(self, this.#host, client)
            this.#host.registerBot(bot)
            current = { bot, self }
            this.#host.setBotInfo(bot, { connection: 'Telegram Bot API 长轮询' })
            bot.setStatus('online')
            connection?.update({ state: 'online', nextRetryAt: undefined })
          }
          if (connection) offset = cursor.parse(connection.store.get(key))
          else if (Date.now() >= expiresAt) offset = undefined
          const items = updates.parse(
            await client.call('getUpdates', {
              offset,
              timeout: this.#config.pollTimeout,
              allowed_updates: ['message', 'channel_post', 'callback_query'],
            }),
          )
          signal.throwIfAborted()
          attempts = 0
          if (current.bot.status !== 'online') {
            current.bot.setStatus('online')
            connection?.update({ state: 'online', nextRetryAt: undefined })
          }
          for (const update of items) {
            signal.throwIfAborted()
            if (offset !== undefined && update.update_id < offset) continue
            const message = update.message ?? update.channel_post
            if (message) this.#message(current.bot, current.self, message)
            if (update.callback_query) {
              const query = callbackSchema.safeParse(update.callback_query)
              if (query.success) {
                try {
                  await current.bot.callback(query.data)
                } catch (error) {
                  signal.throwIfAborted()
                  logger.warn(
                    { err: error, platform, selfId, updateId: update.update_id },
                    'Telegram 按钮回执失败',
                  )
                }
              }
            }
            signal.throwIfAborted()
            offset = update.update_id + 1
            // Telegram may randomly reset update_id after one week without updates.
            const ttl = 6 * 86400000
            expiresAt = Date.now() + ttl
            connection?.store.set(key, offset, { ttl })
          }
        } catch (error) {
          if (signal.aborted) return
          current?.bot.setStatus('offline')
          const failure = error instanceof TelegramApiError ? error : undefined
          const reason = failure?.message ?? 'Telegram 长轮询失败，请检查网络'
          if (failure && [401, 403, 404, 409].includes(failure.code)) {
            connection?.update({ state: 'error', error: reason, nextRetryAt: undefined })
            logger.warn({ err: failure, platform, selfId }, reason)
            return
          }
          const retry =
            failure?.retryAfter ??
            Math.round(Math.min(60000, 1000 * 2 ** Math.min(6, attempts++)) * (0.8 + Math.random() * 0.4))
          connection?.update({ state: 'retrying', error: reason, nextRetryAt: Date.now() + retry })
          logger.warn({ err: error, platform, selfId, retryIn: retry }, reason)
          await delay(retry, undefined, { signal })
        }
      }
    } finally {
      if (current) {
        current.bot.setStatus('offline')
        this.#host.unregisterBot(current.bot)
      }
    }
  }

  #message(bot: TelegramBotImpl, self: TelegramSelf, raw: unknown) {
    const parsed = messageSchema.safeParse(raw)
    if (!parsed.success) {
      this.#host.logger.warn({ platform, selfId: bot.selfId }, '忽略格式无效的 Telegram 消息')
      return
    }
    const value = parsed.data
    const channel = value.chat.type === 'channel'
    const group = channel || value.chat.type === 'group' || value.chat.type === 'supergroup'
    if (!group && value.chat.type !== 'private') return
    const messageId = messageKey(value.chat.id, value.message_id)
    const author = value.sender_chat ?? value.from ?? (channel ? value.chat : undefined)
    if (!author) return
    if (this.#host.ignoreSelf && (value.from?.id === self.id || bot.sentMessageIds.has(messageId))) return
    const actor = { platform, selfId: bot.selfId, userId: String(author.id) }
    const message = incoming(value, self)
    if (!message) return
    const reply = value.reply_to_message
    if (reply?.from?.id === self.id) bot.sentMessageIds.add(messageKey(reply.chat.id, reply.message_id))
    const session = createSession(
      {
        ...actor,
        id: randomUUID(),
        time: value.date * 1000,
        raw,
        bot,
        messageId,
        ...(group ? { messageType: 'group', groupId: String(value.chat.id) } : { messageType: 'private' }),
        message,
        thread: threadOf(value),
        sender: {
          userId: actor.userId,
          nickname: 'first_name' in author ? nameOf(author) : (author.title ?? actor.userId),
        },
        isSuperuser: this.#host.isSuperuser(actor),
        isBotAdmin: this.#host.isBotAdmin(actor),
        sentMessageIds: bot.sentMessageIds,
        mediaReader: bot.mediaReader(),
        progressProvider: bot.progressProvider(),
        interactionProvider: bot.interactionProvider(),
      },
      this.#host.sessionServices,
    )
    this.#host.emit(session)
  }
}
