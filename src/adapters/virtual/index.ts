import { randomUUID } from 'node:crypto'
import type { Adapter, AdapterHost } from '../../core/adapter.ts'
import type {
  Bot,
  BotCapabilities,
  ForwardMessage,
  ForwardNode,
  GroupInfo,
  GroupMemberInfo,
  MessageInfo,
  MessageTarget,
  SendResult,
  UserInfo,
} from '../../core/bot.ts'
import { botActions } from '../../core/bot.ts'
import { dispatchContext } from '../../core/dispatch/trace.ts'
import { UnsupportedError } from '../../core/errors.ts'
import type { BaseEvent, NoticeEvent, RequestEvent } from '../../core/event/index.ts'
import { createSession, type Session } from '../../core/event/index.ts'
import type { ProgressProvider } from '../../core/event/progress.ts'
import type { InteractionCard, InteractionInput, InteractionProvider } from '../../core/interaction/types.ts'
import type { Message, Segment, Sendable } from '../../core/message/index.ts'
import { MediaError, normalizeSendable, seg } from '../../core/message/index.ts'
import { neutralSegments } from '../../core/message/lower.ts'
import type { MediaReadOptions, MediaReadSource } from '../../core/message/media.ts'
import { LruSet } from '../../core/utils/lru.ts'

/** 虚拟机器人记录的目标、消息和关联事件。 */
export interface VirtualSend {
  type: 'private' | 'group'
  target: string
  message: Message
  messageId: string
  eventId?: string
}

/** 虚拟消息的用户、群、昵称、角色及超管选项。 */
export interface VirtualMessageOptions {
  user: string
  nickname?: string
  group?: string | null
  role?: 'owner' | 'admin' | 'member'
  superuser?: boolean
}

export interface VirtualAction {
  action: string
  params: Record<string, unknown>
  eventId?: string
}

export interface VirtualMediaInput {
  data: Buffer
  expiresAt?: number
  error?: MediaError
}

interface VirtualMediaRecord {
  data: Buffer
  expiresAt?: number
  error?: MediaError
}

interface VirtualInteractionRecord {
  session: Pick<Session, 'target' | 'platform' | 'selfId' | 'userId'>
  card: InteractionCard
  messageId: string
  eventId?: string
  closed: boolean
}

export type VirtualRequestInput = RequestEvent extends infer Event
  ? Event extends RequestEvent
    ? Omit<Event, keyof BaseEvent | 'approve' | 'reject'> & Pick<Event, 'name'>
    : never
  : never

type VirtualNoticeInput<T extends NoticeEvent = NoticeEvent> = T extends NoticeEvent
  ? Omit<T, keyof BaseEvent> & Pick<T, 'name'>
  : never

/** 模拟平台操作并记录发送和管理动作的虚拟机器人。 */
export class VirtualBot implements Bot {
  readonly platform = 'virtual'
  readonly selfId: string
  readonly nickname = 'VirtualBot'
  private readonly defaultCapabilities: BotCapabilities
  private currentCapabilities: BotCapabilities
  status: Bot['status'] = 'online'
  readonly sends: VirtualSend[] = []
  readonly actions: VirtualAction[] = []
  readonly sentMessageIds = new LruSet<string>(1000)
  private readonly messages = new Map<string, MessageInfo>()
  private readonly forwards = new Map<string, ForwardMessage[]>()
  private readonly media = new WeakMap<object, VirtualMediaRecord>()
  private readonly interactions = new Map<string, VirtualInteractionRecord>()
  private readonly host: AdapterHost
  private lifetime = new AbortController()

  get signal() {
    return this.lifetime.signal
  }
  disconnect() {
    this.lifetime.abort()
    this.lifetime = new AbortController()
  }

  progressProvider(): ProgressProvider {
    return {
      host: this.host,
      signal: this.signal,
      open: async ({ target }, options) => {
        const mode = (['stream', 'edit', 'typing'] as const).find((item) =>
          this.capabilities.actions.includes(`progress.${item}`),
        )
        if (!mode) return undefined
        const id = randomUUID()
        const action = async (stage: string, text?: string, cancellable = true) => {
          if (cancellable) options.signal?.throwIfAborted()
          const method = `progress.${stage}`
          await this.host.invokeApi({ bot: this, method, args: [text] }, async ([value]) =>
            this.recordAction(method, { mode, id, text: value }),
          )
        }
        if (mode === 'typing') {
          await action('typing')
          return { mode, cancel: () => action('stopTyping', undefined, false) }
        }
        return {
          mode,
          update: async (text) => {
            await action('update', text)
            return { messageId: id }
          },
          finish: async (text) => {
            await action('finish', text)
            return this.record(
              target.type,
              target.id,
              [options.format === 'markdown' ? seg.markdown(text) : seg.text(text)],
              id,
            )
          },
          cancel: () => action('cancel', undefined, false),
        }
      },
    }
  }

  interactionProvider(): InteractionProvider {
    return {
      canPresent: () => this.capabilities.actions.includes('interaction.cards'),
      present: async (session, card) => {
        const messageId = `virtual-ui:${card.id}`
        this.interactions.set(card.id, {
          session: {
            target: session.target,
            platform: session.platform,
            selfId: session.selfId,
            userId: session.userId,
          },
          card,
          messageId,
          ...(dispatchContext.getStore()?.active.value
            ? { eventId: dispatchContext.getStore()?.eventId }
            : {}),
          closed: false,
        })
        this.pruneClosedInteractions()
        this.recordAction('interaction.present', {
          interactionId: card.id,
          card,
          target: session.target,
          userId: session.userId,
        })
        return { messageId }
      },
      update: async (session, messageId, card) => {
        let active = this.interactions.get(card.id)
        if (!active) {
          if (!card.persistent) throw new Error(`虚拟交互 ${card.id} 已结束`)
          active = {
            session: {
              target: session.target,
              platform: session.platform,
              selfId: session.selfId,
              userId: session.userId,
            },
            card,
            messageId,
            closed: card.closed ?? false,
          }
          this.interactions.set(card.id, active)
        } else {
          active.card = card
          active.closed = card.closed ?? false
        }
        this.recordAction('interaction.update', { interactionId: card.id, card })
        return { messageId }
      },
      close: async (_session, messageId) => {
        const interactionId = messageId.replace(/^virtual-ui:/, '')
        const interaction = this.interactions.get(interactionId)
        if (interaction) {
          interaction.closed = true
          interaction.card = { ...interaction.card, closed: true }
        }
        this.recordAction('interaction.close', { interactionId })
      },
    }
  }

  interactionDetails(
    interactionId: string,
  ):
    | { card: InteractionCard; target: Session['target']; userId: string; eventId?: string; closed: boolean }
    | undefined {
    const interaction = this.interactions.get(interactionId)
    if (!interaction) return undefined
    return {
      card: interaction.card,
      target: interaction.session.target,
      userId: interaction.session.userId,
      ...(interaction.eventId === undefined ? {} : { eventId: interaction.eventId }),
      closed: interaction.closed,
    }
  }

  respondInteraction(
    interactionId: string,
    action: string,
    data?: unknown,
    options: { user?: string; version?: number; eventId?: string } = {},
  ): boolean {
    const interaction = this.interactions.get(interactionId)
    if (!interaction || interaction.closed) return false
    const input: InteractionInput = {
      interactionId,
      version: options.version ?? interaction.card.version,
      action,
      ...(data === undefined ? {} : { data }),
      actor: {
        platform: interaction.session.platform,
        selfId: interaction.session.selfId,
        userId: options.user ?? interaction.session.userId,
      },
      target: interaction.session.target,
      messageId: interaction.messageId,
      eventId: options.eventId ?? randomUUID(),
    }
    return this.host.interaction?.(input) === 'handled'
  }

  private pruneClosedInteractions(): void {
    if (this.interactions.size <= 1000) return
    for (const [id, interaction] of this.interactions) {
      if (interaction.closed) this.interactions.delete(id)
      if (this.interactions.size <= 1000) return
    }
  }

  constructor(host: AdapterHost, selfId: string, capabilities: Partial<BotCapabilities> = {}) {
    this.host = host
    this.selfId = selfId
    this.defaultCapabilities = {
      segments: neutralSegments,
      textStyles: ['bold', 'italic', 'underline', 'strike', 'code', 'spoiler'],
      actions: [...botActions, 'getAvatarUrl', 'media.read', 'media.wav'],
      ...capabilities,
    }
    this.currentCapabilities = this.defaultCapabilities
  }

  get capabilities(): BotCapabilities {
    return this.currentCapabilities
  }

  setCapabilities(capabilities?: Partial<BotCapabilities>): void {
    this.currentCapabilities = { ...this.defaultCapabilities, ...capabilities }
  }

  private assertAction(action: string): void {
    if (!this.capabilities.actions.includes(action)) throw new UnsupportedError(this.platform, action)
  }

  async sendPrivate(userId: string, content: Sendable): Promise<SendResult> {
    this.assertAction('sendPrivate')
    return this.send('private', userId, content)
  }

  async sendGroup(groupId: string, content: Sendable): Promise<SendResult> {
    this.assertAction('sendGroup')
    return this.send('group', groupId, content)
  }

  private async send(type: 'private' | 'group', target: string, content: Sendable): Promise<SendResult> {
    const message = await this.host.prepareOutgoing({
      bot: this,
      target: { type, id: target },
      message: normalizeSendable(content),
    })
    if (!Array.isArray(message)) return message.sent
    return this.record(type, target, message)
  }

  private record(
    type: 'private' | 'group',
    target: string,
    message: Message,
    messageId = String(this.sends.length + 1),
  ): SendResult {
    const context = dispatchContext.getStore()
    this.sends.push({
      type,
      target,
      message,
      messageId,
      ...(context?.active.value ? { eventId: context.eventId } : {}),
    })
    this.messages.set(messageId, {
      messageId,
      messageType: type,
      userId: this.selfId,
      ...(type === 'group' ? { groupId: target } : {}),
      time: Date.now(),
      message,
      sender: { userId: this.selfId, nickname: this.nickname },
    })
    this.sentMessageIds.add(messageId)
    this.host.emit({
      id: randomUUID(),
      platform: this.platform,
      selfId: this.selfId,
      time: Date.now(),
      kind: 'internal',
      name: 'bot.message.sent',
      raw: undefined,
      bot: this,
      messageId,
      messageType: type,
      ...(type === 'group' ? { groupId: target } : { userId: target }),
      message,
    })
    return { messageId }
  }

  rememberMessage(message: MessageInfo): void {
    this.messages.set(message.messageId, message)
  }

  registerMedia(segment: Segment, input: Buffer | VirtualMediaInput): void {
    if (!['image', 'audio', 'video', 'file'].includes(segment.type))
      throw new TypeError('虚拟媒体必须绑定到图片、语音、视频或文件段')
    const media = Buffer.isBuffer(input) ? { data: input } : input
    this.media.set(segment, {
      data: Buffer.from(media.data),
      ...(media.expiresAt === undefined ? {} : { expiresAt: media.expiresAt }),
      ...(media.error === undefined ? {} : { error: media.error }),
    })
  }

  async readMedia(
    source: MediaReadSource,
    options: Required<Pick<MediaReadOptions, 'format' | 'maxBytes' | 'signal'>>,
  ): Promise<Buffer> {
    options.signal.throwIfAborted()
    const entry = this.media.get(source.segment)
    if (!entry) throw new MediaError('UNAVAILABLE')
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) throw new MediaError('EXPIRED')
    if (entry.error) throw entry.error
    if (entry.data.length > options.maxBytes) throw new MediaError('TOO_LARGE')
    if (options.format === 'wav' && entry.data.toString('ascii', 0, 4) !== 'RIFF')
      throw new MediaError('DECODE_FAILED')
    return Buffer.from(entry.data)
  }

  recordAction(action: string, params: Record<string, unknown>): void {
    const context = dispatchContext.getStore()
    this.actions.push({ action, params, ...(context?.active.value ? { eventId: context.eventId } : {}) })
  }

  async getMessage(messageId: string): Promise<MessageInfo> {
    this.assertAction('getMessage')
    const message = this.messages.get(messageId)
    if (!message) throw new Error(`Message ${messageId} not found`)
    return message
  }

  async sendForward(target: MessageTarget, nodes: ForwardNode[]): Promise<SendResult> {
    this.assertAction('sendForward')
    const messages: ForwardMessage[] = []
    for (const node of nodes) {
      const message = await this.host.prepareOutgoing({
        bot: this,
        target,
        message: normalizeSendable(node.message),
      })
      if (!Array.isArray(message)) return message.sent
      messages.push({ userId: node.userId, nickname: node.nickname, message })
    }
    const forwardId = String(this.sends.length + 1)
    const result = this.record(target.type, target.id, [seg.forward(forwardId)], forwardId)
    this.forwards.set(forwardId, messages)
    return result
  }

  async getForward(id: string): Promise<ForwardMessage[]> {
    this.assertAction('getForward')
    const messages = this.forwards.get(id)
    if (!messages) throw new Error(`Forward ${id} not found`)
    return messages
  }

  async getGroupMembers(groupId: string): Promise<GroupMemberInfo[]> {
    this.assertAction('getGroupMembers')
    this.recordAction('getGroupMembers', { groupId })
    return []
  }
  async muteMember(groupId: string, userId: string, duration: number): Promise<void> {
    this.assertAction('muteMember')
    this.recordAction('muteMember', { groupId, userId, duration })
  }
  async kickMember(groupId: string, userId: string, options?: { rejectRequest?: boolean }): Promise<void> {
    this.assertAction('kickMember')
    this.recordAction('kickMember', { groupId, userId, ...(options === undefined ? {} : { options }) })
  }
  async setMemberCard(groupId: string, userId: string, card: string): Promise<void> {
    this.assertAction('setMemberCard')
    this.recordAction('setMemberCard', { groupId, userId, card })
  }

  async deleteMessage(messageId: string): Promise<void> {
    this.assertAction('deleteMessage')
    this.recordAction('deleteMessage', { messageId })
    this.messages.delete(messageId)
  }
  async getSelf(): Promise<UserInfo> {
    this.assertAction('getSelf')
    return { userId: this.selfId, nickname: this.nickname }
  }
  async getGroupList(): Promise<GroupInfo[]> {
    this.assertAction('getGroupList')
    return []
  }
  async getGroupMember(groupId: string, userId: string): Promise<GroupMemberInfo> {
    this.assertAction('getGroupMember')
    return { groupId, userId, nickname: userId }
  }
  async getFriendList(): Promise<UserInfo[]> {
    this.assertAction('getFriendList')
    return []
  }
  async call(action: string, params?: Record<string, unknown>): Promise<unknown> {
    this.assertAction('call')
    this.recordAction(action, params ?? {})
    return {}
  }

  getAvatarUrl(_userId: string): string | undefined {
    this.assertAction('getAvatarUrl')
    return undefined
  }
}

/** 用于测试和调试的进程内虚拟平台适配器。 */
export class VirtualAdapter implements Adapter {
  readonly platform = 'virtual'
  readonly bot: VirtualBot
  private readonly host: AdapterHost
  private queue: Promise<void> = Promise.resolve()

  constructor(host: AdapterHost, options: { selfId?: string; capabilities?: Partial<BotCapabilities> } = {}) {
    this.host = host
    this.bot = new VirtualBot(host, options.selfId ?? '10000', options.capabilities)
  }

  async start(): Promise<void> {
    this.bot.status = 'online'
    this.host.registerBot(this.bot)
    this.host.setBotInfo(this.bot, { connection: '虚拟' })
    this.host.emit({
      id: randomUUID(),
      platform: this.platform,
      selfId: this.bot.selfId,
      time: Date.now(),
      kind: 'internal',
      name: 'bot.online',
      raw: undefined,
      bot: this.bot,
      status: 'online',
    })
  }

  async stop(): Promise<void> {
    this.bot.status = 'offline'
    this.bot.disconnect()
    this.host.unregisterBot(this.bot)
  }

  async reconfigure(_config: unknown): Promise<void> {}

  run<T>(run: () => Promise<T>, capabilities?: Partial<BotCapabilities>): Promise<T> {
    const work = this.queue.then(async () => {
      this.bot.setCapabilities(capabilities)
      try {
        return await run()
      } finally {
        this.bot.setCapabilities()
      }
    })
    this.queue = work.then(
      () => undefined,
      (error: unknown) => {
        this.host.logger.debug({ err: error }, 'Virtual dispatch failed')
      },
    )
    return work
  }

  receive(content: string | Message, options: VirtualMessageOptions): Promise<VirtualSend[]> {
    return this.run(async () => (await this.dispatchMessage(content, options)).sends)
  }

  async respond(
    interactionId: string,
    action: string,
    data?: unknown,
    options?: { user?: string; version?: number; eventId?: string },
  ): Promise<boolean> {
    const handled = this.bot.respondInteraction(interactionId, action, data, options)
    if (handled) await this.host.whenIdle()
    return handled
  }

  click(
    interactionId: string,
    action: string,
    data?: unknown,
    options?: { user?: string; version?: number; eventId?: string },
  ): Promise<boolean> {
    return this.respond(interactionId, action, data, options)
  }

  submit(
    interactionId: string,
    data: unknown,
    options?: { user?: string; version?: number; eventId?: string },
  ): Promise<boolean> {
    return this.respond(interactionId, 'submit', data, options)
  }

  async dispatchMessage(
    content: string | Message,
    options: VirtualMessageOptions,
  ): Promise<{ messageId: string; eventId: string; sends: VirtualSend[] }> {
    const start = this.bot.sends.length
    const id = randomUUID()
    const session = createSession(
      {
        id,
        platform: this.platform,
        selfId: this.bot.selfId,
        time: Date.now(),
        raw: undefined,
        bot: this.bot,
        messageId: id,
        userId: options.user,
        message: typeof content === 'string' ? [seg.text(content)] : content,
        progressProvider: this.bot.progressProvider(),
        interactionProvider: this.bot.interactionProvider(),
        mediaReader: { read: (source, mediaOptions) => this.bot.readMedia(source, mediaOptions) },
        sender: { userId: options.user, nickname: options.nickname ?? options.user, role: options.role },
        isSuperuser:
          options.superuser ??
          this.host.isSuperuser({ platform: this.platform, selfId: this.bot.selfId, userId: options.user }),
        isBotAdmin: this.host.isBotAdmin({
          platform: this.platform,
          selfId: this.bot.selfId,
          userId: options.user,
        }),
        sentMessageIds: this.bot.sentMessageIds,
        ...(options.group == null
          ? { messageType: 'private' as const }
          : { messageType: 'group' as const, groupId: options.group }),
      },
      this.host.sessionServices,
    )
    this.bot.rememberMessage({
      messageId: session.messageId,
      messageType: session.messageType,
      userId: session.userId,
      ...(session.groupId === undefined ? {} : { groupId: session.groupId }),
      time: session.time,
      message: session.message,
      sender: session.sender,
    })
    this.host.emit(session)
    await this.host.whenIdle()
    return { messageId: session.messageId, eventId: session.id, sends: this.bot.sends.slice(start) }
  }

  async emitNotice(input: VirtualNoticeInput): Promise<string> {
    const id = randomUUID()
    this.host.emit({
      ...input,
      id,
      platform: this.platform,
      selfId: this.bot.selfId,
      time: Date.now(),
      raw: undefined,
      bot: this.bot,
      kind: 'notice',
    })
    await this.host.whenIdle()
    return id
  }

  async emitRequest(input: VirtualRequestInput): Promise<string> {
    const id = randomUUID()
    const params = () => ({
      name: input.name,
      userId: input.userId,
      ...('groupId' in input ? { groupId: input.groupId } : {}),
    })
    this.host.emit({
      ...input,
      id,
      platform: this.platform,
      selfId: this.bot.selfId,
      time: Date.now(),
      raw: undefined,
      bot: this.bot,
      kind: 'request',
      approve: async (remark?: string) => {
        this.bot.recordAction('approve', { ...params(), ...(remark === undefined ? {} : { remark }) })
      },
      reject: async (reason?: string) => {
        this.bot.recordAction('reject', { ...params(), ...(reason === undefined ? {} : { reason }) })
      },
    })
    await this.host.whenIdle()
    return id
  }
}
