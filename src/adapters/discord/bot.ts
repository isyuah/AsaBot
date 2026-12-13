import { randomUUID } from 'node:crypto'
import type { AdapterHost } from '../../core/adapter.ts'
import type {
  Bot,
  BotCapabilities,
  MessageTarget,
  SendResult,
  ThreadTarget,
  UserInfo,
} from '../../core/bot.ts'
import { DeliveryAttempt } from '../../core/delivery.ts'
import { dispatchContext } from '../../core/dispatch/trace.ts'
import { NotConnectedError, UnsupportedError } from '../../core/errors.ts'
import type { ProgressProvider } from '../../core/event/progress.ts'
import type { InteractionProvider } from '../../core/interaction/types.ts'
import { type Message, normalizeSendable, type Sendable, seg } from '../../core/message/index.ts'
import { LruSet } from '../../core/utils/lru.ts'
import { operation, snowflake } from './actions.ts'
import { type DiscordConfig, platform } from './config.ts'
import { canPresent, renderCard } from './interactions.ts'
import { DiscordMedia } from './media.ts'
import { incoming, outgoing } from './message.ts'
import {
  type DiscordCommand,
  type DiscordDelivery,
  DiscordError,
  type DiscordTransport,
  request,
} from './transport.ts'

export const discordCapabilities: BotCapabilities = {
  segments: ['text', 'markdown', 'at', 'reply', 'image', 'audio', 'video', 'file', 'discord:components'],
  textStyles: ['bold', 'italic', 'underline', 'strike', 'code', 'spoiler'],
  actions: [
    'sendPrivate',
    'sendGroup',
    'sendThread',
    'getMessage',
    'deleteMessage',
    'getSelf',
    'getGroupList',
    'getGroupMember',
    'getGroupMembers',
    'muteMember',
    'kickMember',
    'setMemberCard',
    'call',
    'media.read',
    'progress.edit',
    'interaction.cards',
  ],
}

function classify(error: unknown) {
  if (!(error instanceof DiscordError) || !error.status || error.status >= 500) return undefined
  const platformCode = error.code ?? error.status
  if (error.status === 429) return { code: 'RATE_LIMITED' as const, platformCode }
  if (error.status === 403 || error.status === 404)
    return { code: 'CONVERSATION_UNAVAILABLE' as const, platformCode }
  return { code: 'DELIVERY_REJECTED' as const, platformCode }
}

export class DiscordBot implements Bot {
  readonly platform = platform
  readonly capabilities: BotCapabilities
  readonly selfId: string
  readonly nickname: string
  readonly avatar?: string
  readonly sentMessageIds = new LruSet<string>(4096)
  readonly media: DiscordMedia
  readonly #self: UserInfo
  readonly #host: AdapterHost
  readonly #transport: DiscordTransport
  readonly #shutdown: AbortSignal
  readonly #commands = new Map<string, { target: MessageTarget; command: DiscordCommand }>()
  #status: Bot['status'] = 'connecting'

  constructor(
    self: UserInfo,
    host: AdapterHost,
    transport: DiscordTransport,
    shutdown: AbortSignal,
    config: DiscordConfig,
  ) {
    this.#self = self
    this.selfId = self.userId
    this.nickname = self.nickname
    this.avatar = self.avatar
    this.#host = host
    this.#transport = transport
    this.#shutdown = shutdown
    this.media = new DiscordMedia(shutdown, config.mediaMaxBytes)
    const cards = transport.interactionDelivery !== 'http'
    this.capabilities = {
      segments: discordCapabilities.segments.filter((segment) => cards || segment !== 'discord:components'),
      textStyles: discordCapabilities.textStyles,
      actions: discordCapabilities.actions.filter(
        (action) =>
          (config.guildMembers || action !== 'getGroupMembers') && (cards || action !== 'interaction.cards'),
      ),
    }
  }

  get status() {
    return this.#status
  }

  setStatus(status: Bot['status']) {
    const previous = this.#status
    this.#status = status
    if (previous === status || (previous !== 'online' && status !== 'online')) return
    const event = {
      kind: 'internal' as const,
      id: randomUUID(),
      platform,
      selfId: this.selfId,
      bot: this,
      time: Date.now(),
      raw: undefined,
    }
    this.#host.emit(
      status === 'online'
        ? { ...event, name: 'bot.online', status }
        : { ...event, name: 'bot.offline', status: 'offline' },
    )
  }

  bindCommand(eventId: string, target: MessageTarget, command: DiscordCommand) {
    this.#commands.set(eventId, { target, command })
  }

  async finishCommand(eventId: string) {
    const pending = this.#commands.get(eventId)
    if (!pending) return
    this.#commands.delete(eventId)
    if (!this.#shutdown.aborted)
      await request(() => pending.command.respond({ content: '命令已处理，未产生回复。' }))
  }

  sendGroup(id: string, content: Sendable) {
    return this.#send({ type: 'group', id }, content)
  }
  sendPrivate(id: string, content: Sendable) {
    return this.#send({ type: 'private', id }, content)
  }
  sendThread(target: ThreadTarget, content: Sendable) {
    return this.#send(target, content)
  }

  #send(target: MessageTarget, content: Sendable, components?: DiscordDelivery['components']) {
    const attempt = new DeliveryAttempt(this, target)
    return attempt.run(async () => {
      this.#online()
      const input = normalizeSendable(content)
      if (components) input.push({ type: 'discord:components', data: { components } })
      const message = await this.#host.prepareOutgoing({ bot: this, target, message: input })
      if (!Array.isArray(message)) return message.sent
      let result: SendResult | undefined
      for await (const payload of outgoing(message, this.media)) {
        if (components && message.some((part) => part.type === 'discord:components'))
          payload.components = components
        const id = await this.#deliver(attempt, payload)
        result = attempt.confirm(
          this.#record(target, id, [
            ...(payload.content ? [seg.text(payload.content)] : []),
            ...(payload.files ?? []).map(() => seg.file(`discord-sent:${id}`)),
          ]),
        )
      }
      if (!result) throw new Error('没有可发送的 Discord 消息内容')
      return result
    })
  }

  #deliver(attempt: DeliveryAttempt, payload: DiscordDelivery) {
    this.#online()
    const target = attempt.target
    const context = dispatchContext.getStore()
    const pending = context?.active.value && this.#commands.get(context.eventId)
    if (
      pending &&
      pending.target.type === target.type &&
      pending.target.id === target.id &&
      pending.target.thread?.id === target.thread?.id
    ) {
      this.#commands.delete(context.eventId)
      return attempt.request(() => request(() => pending.command.respond(payload)), classify)
    }
    return attempt.request(() => request(() => this.#transport.send(target, payload)), classify)
  }

  #online() {
    if (this.status !== 'online' || this.#shutdown.aborted) throw new NotConnectedError('Discord 尚未上线')
  }

  #record(target: MessageTarget, messageId: string, message: Message) {
    this.sentMessageIds.add(messageId)
    const context = dispatchContext.getStore()
    this.#host.emit({
      id: randomUUID(),
      time: Date.now(),
      kind: 'internal',
      name: 'bot.message.sent',
      raw: undefined,
      platform,
      selfId: this.selfId,
      bot: this,
      messageId,
      message,
      messageType: target.type,
      ...(target.type === 'private' ? { userId: target.id } : { groupId: target.id }),
      ...(context?.active.value && { eventId: context.eventId }),
      thread: target.thread,
    })
    return { messageId, thread: target.thread }
  }

  #edit(attempt: DeliveryAttempt, messageId: string, payload: DiscordDelivery) {
    this.#online()
    return attempt.request(
      () =>
        request(() =>
          this.#transport.edit(messageId, { ...payload, allowedMentions: { parse: [], repliedUser: false } }),
        ),
      classify,
    )
  }

  interactionProvider(): InteractionProvider | undefined {
    if (!this.capabilities.actions.includes('interaction.cards')) return undefined
    return {
      canPresent,
      present: (session, card) => {
        const { content, components } = renderCard(card)
        return this.#send(session.target, content ?? card.view.title, components)
      },
      update: async (session, messageId, card) => {
        await this.#edit(new DeliveryAttempt(this, session.target), messageId, renderCard(card))
        return { messageId }
      },
      close: async (session, messageId) => {
        if (!this.#shutdown.aborted)
          await this.#edit(new DeliveryAttempt(this, session.target), messageId, { components: [] })
      },
    }
  }

  progressProvider(): ProgressProvider {
    return {
      host: this.#host,
      signal: this.#shutdown,
      open: async (session, options) => {
        let messageId: string | undefined
        let finished = false
        const attempt = new DeliveryAttempt(this, session.target)
        const write = async (content: string) => {
          options.signal?.throwIfAborted()
          const payload = { content, allowedMentions: { parse: [] } }
          if (messageId) await this.#edit(attempt, messageId, payload)
          else messageId = await this.#deliver(attempt, payload)
          return { messageId }
        }
        return {
          mode: 'edit',
          minInterval: 1000,
          maxFrameBytes: 2000,
          update: write,
          finish: async (text) => {
            const sent = await write(text)
            finished = true
            return this.#record(session.target, sent.messageId, [
              options.format === 'markdown' ? seg.markdown(text) : seg.text(text),
            ])
          },
          cancel: async () => {
            if (messageId && !finished && !this.#shutdown.aborted) await this.deleteMessage(messageId)
          },
        }
      },
    }
  }

  async getSelf() {
    return this.#self
  }
  async getMessage(messageId: string) {
    this.#online()
    return incoming(await request(() => this.#transport.get(messageId)), this.media)
  }
  async deleteMessage(messageId: string) {
    this.#online()
    await request(() => this.#transport.delete(messageId))
  }

  async sendForward(): Promise<never> {
    throw new UnsupportedError(platform, 'sendForward')
  }
  async getForward(): Promise<never> {
    throw new UnsupportedError(platform, 'getForward')
  }
  async getGroupList() {
    this.#online()
    return request(() => this.#transport.groups())
  }
  async getGroupMember(groupId: string, userId: string) {
    this.#online()
    if (!snowflake.safeParse(groupId).success || !snowflake.safeParse(userId).success)
      throw new DiscordError(400)
    return request(() => this.#transport.member(groupId, userId))
  }
  async getGroupMembers(groupId: string) {
    this.#online()
    if (!this.capabilities.actions.includes('getGroupMembers'))
      throw new UnsupportedError(platform, 'getGroupMembers')
    if (!snowflake.safeParse(groupId).success) throw new DiscordError(400)
    return request(() => this.#transport.members(groupId))
  }
  async muteMember(groupId: string, userId: string, duration: number) {
    await this.call('muteMember', { groupId, userId, duration })
  }
  async kickMember(groupId: string, userId: string, options?: { rejectRequest?: boolean }) {
    if (options?.rejectRequest) throw new UnsupportedError(platform, 'kickMember.rejectRequest')
    await this.call('kickMember', { groupId, userId })
  }
  async setMemberCard(groupId: string, userId: string, card: string) {
    await this.call('setMemberCard', { groupId, userId, card })
  }
  async getFriendList(): Promise<never> {
    throw new UnsupportedError(platform, 'getFriendList')
  }
  async call(action: string, params: Record<string, unknown> = {}) {
    this.#online()
    const input = operation(action, params)
    return request(() => this.#transport.execute(input))
  }
}
