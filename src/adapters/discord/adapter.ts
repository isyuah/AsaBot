import { randomUUID } from 'node:crypto'
import type { Adapter, AdapterHost } from '../../core/adapter.ts'
import { createSession } from '../../core/event/index.ts'
import { LruSet } from '../../core/utils/lru.ts'
import { DiscordBot } from './bot.ts'
import { type DiscordConfig, discordSchema, platform } from './config.ts'
import { actionInput } from './interactions.ts'
import { incoming } from './message.ts'
import {
  type DiscordCommand,
  type DiscordMessage,
  type DiscordTransport,
  discordTarget,
  request,
} from './transport.ts'

export interface DiscordAdapterOptions {
  createTransport?: (config: DiscordConfig) => DiscordTransport
}

interface Running {
  transport?: DiscordTransport
  bot?: DiscordBot
  shutdown: AbortController
  retry?: NodeJS.Timeout
}

const failures = {
  auth: 'Discord 认证失败，请检查 Bot Token',
  intent: 'Discord 未授权 Intent，请检查 Message Content 和 Server Members 配置',
  gateway: 'Discord Gateway 拒绝连接，请检查应用与分片设置',
  registration: 'Discord /asa 注册失败，请检查应用命令权限和服务器 ID',
  network: 'Discord Gateway 连接失败，正在重试',
}

export class DiscordAdapter implements Adapter {
  readonly platform = platform
  readonly #host: AdapterHost
  readonly #options: DiscordAdapterOptions
  readonly #seen = new LruSet<string>(8192)
  #config: DiscordConfig
  #running?: Running
  #retries = 0

  constructor(config: DiscordConfig, host: AdapterHost, options: DiscordAdapterOptions = {}) {
    this.#config = config
    this.#host = host
    this.#options = options
  }

  async start() {
    if (this.#running) return
    const running: Running = { shutdown: new AbortController() }
    this.#running = running
    this.#host.connection?.update({ state: 'connecting' })
    void this.#connect(running).catch(() => this.#failed(running, 'network'))
  }

  async #connect(running: Running) {
    const config = this.#config
    const host = this.#host
    let transport: DiscordTransport
    if (this.#options.createTransport) transport = this.#options.createTransport(config)
    else {
      const { DiscordGateway } = await import('./sdk.ts')
      if (this.#running !== running) return
      transport = new DiscordGateway(config)
    }
    running.transport = transport
    const current = () => this.#running === running && !running.shutdown.signal.aborted
    const log = host.logger.child({ platform, connectionId: host.connection?.id })
    await transport.start({
      interactionError: (eventId) => {
        if (current()) log.warn({ eventId }, 'Discord 交互应答失败')
      },
      ready: (self) => {
        if (!current()) return
        if (!running.bot) {
          const bot = new DiscordBot(self, host, transport, running.shutdown.signal, config)
          try {
            host.registerBot(bot)
          } catch {
            this.#failed(running, 'gateway')
            return
          }
          running.bot = bot
          host.setBotInfo(bot, { connection: 'Discord Gateway' })
        }
        this.#retries = 0
        running.bot.setStatus('online')
        const delivery = transport.interactionDelivery
        const error =
          delivery === 'http'
            ? 'Discord 已配置 Interactions Endpoint URL，斜杠命令和按钮由外部服务接收。请清空该地址后重新连接，当前使用文字交互。'
            : delivery === 'unknown'
              ? 'Discord 应用交互投递方式查询失败，请检查网络和 Interactions Endpoint URL 配置。'
              : undefined
        if (error) log.warn(error)
        host.connection?.update({ state: 'online', error })
      },
      reconnecting: () => {
        if (!current()) return
        running.bot?.setStatus('connecting')
        host.connection?.update({ state: 'retrying', error: 'Discord Gateway 正在恢复连接' })
      },
      failed: (reason) => {
        if (!current()) return
        if (reason === 'registration') {
          log.warn(failures.registration)
          host.connection?.update({ state: 'online', error: failures.registration })
        } else this.#failed(running, reason)
      },
      invalidNotice: (platformType) => {
        if (current()) log.warn({ platformType }, 'Discord 通知字段无效')
      },
      notice: (notice) => {
        const bot = running.bot
        if (!current() || !bot) return
        void Promise.resolve(
          host.emit({
            ...notice,
            kind: 'notice',
            id: randomUUID(),
            time: Date.now(),
            platform,
            selfId: bot.selfId,
            bot,
          }),
        ).catch(() => log.warn({ platformType: notice.platformType }, 'Discord 通知分发失败'))
      },
      message: (message) => {
        if (!current() || !running.bot || (message.author.userId === running.bot.selfId && host.ignoreSelf))
          return
        if (message.authorBot && message.author.userId !== running.bot.selfId) return
        if (this.#seen.has(message.id)) return
        this.#seen.add(message.id)
        void this.#dispatch(running.bot, message).catch(() =>
          log.warn({ eventId: message.id }, 'Discord 消息分发失败'),
        )
      },
      command: async (command) => {
        if (!current() || !running.bot || !config.slashCommands || this.#seen.has(command.id)) return
        this.#seen.add(command.id)
        try {
          await request(() => command.defer())
          if (!current()) return
          await this.#dispatch(running.bot, command, command)
        } catch (err) {
          if (current()) log.warn({ err, eventId: command.id }, 'Discord 斜杠命令响应失败')
        }
      },
      component: async (action) => {
        const bot = running.bot
        if (!current() || !bot || this.#seen.has(action.eventId)) return
        this.#seen.add(action.eventId)
        try {
          await request(() => action.defer())
          if (!current()) return
          const parsed = actionInput(action)
          const result =
            parsed &&
            host.interaction?.({
              ...parsed,
              eventId: action.eventId,
              actor: { platform, selfId: bot.selfId, userId: action.userId },
              target: { platform, selfId: bot.selfId, ...discordTarget(action, action.userId) },
              messageId: action.messageId,
            })
          if (result !== 'handled') await request(() => action.expired())
        } catch (err) {
          if (current()) log.warn({ err, eventId: action.eventId }, 'Discord 组件响应失败')
        }
      },
    })
  }

  async #dispatch(bot: DiscordBot, message: DiscordMessage, command?: DiscordCommand) {
    const body = incoming(message, bot.media)
    if (!body.message.length) return
    const actor = { platform, selfId: bot.selfId, userId: body.userId }
    const session = createSession(
      {
        ...actor,
        ...body,
        id: randomUUID(),
        bot,
        raw: { guildId: message.guildId, channelId: message.channelId, id: message.id, command: !!command },
        messageId: command ? `interaction:${command.id}` : body.messageId,
        sentMessageIds: bot.sentMessageIds,
        mediaConversationId: message.channelId,
        mediaReader: bot.media,
        progressProvider: bot.progressProvider(),
        interactionProvider: bot.interactionProvider(),
        isSuperuser: this.#host.isSuperuser(actor),
        isBotAdmin: this.#host.isBotAdmin(actor),
      },
      this.#host.sessionServices,
    )
    if (command) bot.bindCommand(session.id, session.target, command)
    try {
      await this.#host.emit(session)
    } finally {
      if (command) await bot.finishCommand(session.id)
    }
  }

  #failed(running: Running, reason: Exclude<keyof typeof failures, 'registration'>) {
    if (this.#running !== running || running.shutdown.signal.aborted) return
    const error = failures[reason]
    this.#host.logger.warn({ platform }, error)
    void this.#close(running)
    if (reason !== 'network') {
      this.#host.connection?.update({ state: 'error', error })
      return
    }
    const delay = Math.min(60_000, 1000 * 2 ** this.#retries++)
    this.#host.connection?.update({ state: 'retrying', error, nextRetryAt: Date.now() + delay })
    running.retry = setTimeout(() => {
      if (this.#running !== running) return
      this.#running = undefined
      void this.start()
    }, delay)
    running.retry.unref()
  }

  async #close(running: Running) {
    if (running.shutdown.signal.aborted) return
    running.shutdown.abort()
    if (running.bot) {
      running.bot.setStatus('offline')
      this.#host.unregisterBot(running.bot)
    }
    const transport = running.transport
    if (transport)
      await request(() => transport.close()).catch((err: unknown) =>
        this.#host.logger.warn({ err }, 'Discord 关闭失败'),
      )
  }

  async stop() {
    const running = this.#running
    if (!running) return
    this.#running = undefined
    clearTimeout(running.retry)
    this.#retries = 0
    await this.#close(running)
  }

  async reconfigure(config: unknown) {
    const next = discordSchema.parse(config)
    await this.stop()
    this.#seen.clear()
    this.#config = next
    await this.start()
  }
}
