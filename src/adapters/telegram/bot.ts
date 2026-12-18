import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AdapterHost } from '../../core/adapter.ts'
import type {
  Bot,
  BotCapabilities,
  GroupMemberInfo,
  MessageTarget,
  SendResult,
  ThreadTarget,
} from '../../core/bot.ts'
import { DeliveryAttempt } from '../../core/delivery.ts'
import { dispatchContext } from '../../core/dispatch/trace.ts'
import { NotConnectedError, UnsupportedError } from '../../core/errors.ts'
import type { Session } from '../../core/event/index.ts'
import type { ProgressProvider } from '../../core/event/progress.ts'
import type { InteractionCard, InteractionProvider } from '../../core/interaction/types.ts'
import { type Message, normalizeSendable, type Sendable, seg } from '../../core/message/index.ts'
import type { MediaSourceReader, MediaSourceStream } from '../../core/message/media.ts'
import { LruSet } from '../../core/utils/lru.ts'
import { classifySend, TelegramApiError, type TelegramClient } from './client.ts'
import { platform } from './config.ts'
import {
  messageKey,
  nameOf,
  parseMessageKey,
  type TelegramCallback,
  type TelegramMessage,
  type TelegramSelf,
  threadOf,
  userSchema,
} from './incoming.ts'
import { canPresent, keyboard } from './interactions.ts'
import { destination, mediaRequest, outgoing, sentMessage } from './outgoing.ts'

export const telegramCapabilities: BotCapabilities = {
  segments: ['text', 'at', 'reply', 'image', 'audio', 'video', 'file', 'telegram:keyboard'],
  textStyles: ['bold', 'italic', 'underline', 'strike', 'code', 'spoiler'],
  actions: [
    'sendPrivate',
    'sendGroup',
    'sendThread',
    'deleteMessage',
    'getSelf',
    'getGroupMember',
    'muteMember',
    'kickMember',
    'setMemberCard',
    'call',
    'media.read',
    'progress.edit',
    'interaction.cards',
    'telegram.downloadMedia',
    'telegram.sendText',
    'telegram.editText',
    'telegram.closeKeyboard',
  ],
}
export interface TelegramBot extends Bot {
  readonly platform: typeof platform
  readonly username: string
  call(action: string, params?: Record<string, unknown> | FormData): Promise<unknown>
}
export interface TelegramSession extends Session {
  readonly platform: typeof platform
  readonly bot: TelegramBot
  readonly raw: TelegramMessage
}

const member = z.object({
  status: z.string(),
  user: userSchema,
  custom_title: z.string().optional(),
  tag: z.string().optional(),
})
const memberId = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.int().positive())
const permissions = [
  'can_send_messages',
  'can_send_audios',
  'can_send_documents',
  'can_send_photos',
  'can_send_videos',
  'can_send_video_notes',
  'can_send_voice_notes',
  'can_send_polls',
  'can_send_other_messages',
  'can_add_web_page_previews',
  'can_react_to_messages',
  'can_edit_tag',
  'can_change_info',
  'can_invite_users',
  'can_pin_messages',
  'can_manage_topics',
]
const resultSchema = z.object({ messageId: z.string() })
const textSchema = z.string().min(1).max(4096)

interface ActiveKeyboard {
  entries: ReturnType<typeof keyboard>['entries']
  thread: MessageTarget['thread']
  messageId?: string
  persistent?: boolean
  endsAt?: number
}

interface PersistedTelegramKeyboard {
  messageId: string
  entries: [string, ReturnType<typeof keyboard>['entries'] extends Map<string, infer V> ? V : never][]
  thread?: MessageTarget['thread']
  endsAt?: number
}

const persistedKeyboardsKey = 'telegram:interactions'
const maxPersistedKeyboards = 2000

export class TelegramBotImpl implements TelegramBot {
  readonly platform = platform
  readonly capabilities = telegramCapabilities
  readonly selfId: string
  readonly username: string
  readonly nickname: string
  readonly sentMessageIds = new LruSet<string>(8192)
  readonly #host: AdapterHost
  readonly #client: TelegramClient
  readonly #keyboards = new Map<string, ActiveKeyboard>()
  readonly #pendingButtons = new Map<string, ActiveKeyboard>()
  #status: Bot['status'] = 'connecting'

  constructor(self: TelegramSelf, host: AdapterHost, client: TelegramClient) {
    this.selfId = String(self.id)
    this.username = self.username
    this.nickname = nameOf(self)
    this.#host = host
    this.#client = client
    this.#loadPersistentKeyboards()
  }

  #loadPersistentKeyboards(): void {
    const saved = this.#host.connection?.store.get<PersistedTelegramKeyboard[]>(persistedKeyboardsKey)
    if (!Array.isArray(saved)) return
    const now = Date.now()
    let pruned = false
    for (const item of saved) {
      if (item.endsAt !== undefined && item.endsAt <= now) {
        pruned = true
        continue
      }
      this.#keyboards.set(item.messageId, {
        entries: new Map(item.entries),
        thread: item.thread,
        messageId: item.messageId,
        persistent: true,
        ...(item.endsAt === undefined ? {} : { endsAt: item.endsAt }),
      })
    }
    if (pruned) this.#savePersistentKeyboards()
  }

  #savePersistentKeyboards(): void {
    const store = this.#host.connection?.store
    if (!store) return
    const now = Date.now()
    const items: PersistedTelegramKeyboard[] = []
    for (const [messageId, active] of this.#keyboards) {
      if (!active.persistent) continue
      if (active.endsAt !== undefined && active.endsAt <= now) {
        this.#keyboards.delete(messageId)
        continue
      }
      items.push({
        messageId,
        entries: [...active.entries.entries()],
        ...(active.thread === undefined ? {} : { thread: active.thread }),
        ...(active.endsAt === undefined ? {} : { endsAt: active.endsAt }),
      })
    }
    store.set(persistedKeyboardsKey, items.slice(-maxPersistedKeyboards))
  }

  get status() {
    return this.#status
  }

  setStatus(status: 'online' | 'offline'): void {
    if (this.#status === status) return
    this.#status = status
    const event = {
      id: randomUUID(),
      kind: 'internal' as const,
      platform,
      selfId: this.selfId,
      time: Date.now(),
      raw: undefined,
      bot: this,
    }
    this.#host.emit(
      status === 'online'
        ? { ...event, name: 'bot.online', status }
        : { ...event, name: 'bot.offline', status },
    )
  }

  #assertOnline() {
    if (this.#status !== 'online') throw new NotConnectedError('Telegram 未上线')
  }

  async getSelf() {
    return { userId: this.selfId, nickname: this.nickname, username: this.username }
  }

  async getGroupMember(groupId: string, userId: string): Promise<GroupMemberInfo> {
    this.#assertOnline()
    const info = member.parse(
      await this.#client.call('getChatMember', {
        chat_id: groupId,
        user_id: memberId.parse(userId),
      }),
    )
    return {
      groupId,
      userId: String(info.user.id),
      nickname: nameOf(info.user),
      card: info.tag ?? info.custom_title,
      title: info.custom_title,
      role: info.status === 'creator' ? 'owner' : info.status === 'administrator' ? 'admin' : 'member',
    }
  }

  async call(action: string, params?: Record<string, unknown> | FormData) {
    this.#assertOnline()
    if (/^(getupdates|setwebhook|deletewebhook|logout|close)$/i.test(action))
      throw new UnsupportedError(platform, action)
    return this.#client.call(action, params)
  }

  async deleteMessage(messageId: string) {
    this.#assertOnline()
    await this.#client.call('deleteMessage', parseMessageKey(messageId))
    this.#keyboards.delete(messageId)
    this.sentMessageIds.delete(messageId)
  }

  sendPrivate(id: string, content: Sendable) {
    return this.#send({ type: 'private', id }, content)
  }
  sendGroup(id: string, content: Sendable) {
    return this.#send({ type: 'group', id }, content)
  }
  sendThread(target: ThreadTarget, content: Sendable) {
    return this.#send(target, content)
  }

  #send(target: MessageTarget, content: Sendable): Promise<SendResult> {
    const attempt = new DeliveryAttempt(this, target)
    return attempt.run(async () => {
      this.#assertOnline()
      const prepared = await this.#host.prepareOutgoing({
        bot: this,
        target,
        message: normalizeSendable(content),
      })
      if (!Array.isArray(prepared)) return prepared.sent
      let sent: SendResult | undefined
      for (const part of outgoing(prepared, target)) {
        const { method, body } = part.media
          ? await mediaRequest(part.media, part.params, this.#client.signal)
          : { method: 'sendMessage', body: { ...part.params, text: part.text, entities: part.entities } }
        this.#assertOnline()
        const response = await attempt.request(
          async () => sentMessage.parse(await this.#client.call(method, body)),
          classifySend,
        )
        const id = messageKey(target.id, response.message_id)
        sent = attempt.confirm({ messageId: id, thread: target.thread })
        this.#record(target, part.message, id)
      }
      if (!sent) throw new Error('没有可发送的 Telegram 消息内容')
      return sent
    })
  }

  #record(target: MessageTarget, message: Message, messageId: string) {
    this.sentMessageIds.add(messageId)
    const context = dispatchContext.getStore()
    this.#host.emit({
      id: randomUUID(),
      kind: 'internal',
      name: 'bot.message.sent',
      time: Date.now(),
      raw: undefined,
      bot: this,
      platform,
      selfId: this.selfId,
      messageId,
      messageType: target.type,
      thread: target.thread,
      ...(target.type === 'group' ? { groupId: target.id } : { userId: target.id }),
      ...(context?.active.value && { eventId: context.eventId }),
      message,
    })
  }

  async #write(
    target: MessageTarget,
    text: string,
    existing?: string,
    markup?: ReturnType<typeof keyboard>['reply_markup'],
    signal?: AbortSignal,
  ): Promise<SendResult> {
    this.#assertOnline()
    const attempt = new DeliveryAttempt(this, target)
    const method = existing ? 'telegram.editText' : 'telegram.sendText'
    const address = existing ? parseMessageKey(existing) : destination(target)
    if (address.chat_id !== target.id) throw new Error('Telegram 更新目标与原会话不匹配')
    const value = await this.#host.invokeApi({ bot: this, method, args: [text] }, async ([value]) => {
      const body = { ...address, text: textSchema.parse(value), reply_markup: markup }
      return attempt.request(async () => {
        try {
          const sent = sentMessage.parse(
            await this.#client.call(existing ? 'editMessageText' : 'sendMessage', body, signal),
          )
          return { messageId: messageKey(target.id, sent.message_id) }
        } catch (error) {
          if (existing && error instanceof TelegramApiError && error.unchanged) return { messageId: existing }
          throw error
        }
      }, classifySend)
    })
    const result = resultSchema.parse(value)
    this.sentMessageIds.add(result.messageId)
    return { ...result, thread: target.thread }
  }

  progressProvider(): ProgressProvider {
    return {
      host: this.#host,
      signal: this.#client.signal,
      open: async ({ target }, options) => {
        let sent: SendResult | undefined
        let last: string | undefined
        const write = async (text: string) => {
          if (sent && last === text) return sent
          sent = await this.#write(target, text, sent?.messageId, undefined, options.signal)
          last = text
          return sent
        }
        return {
          mode: 'edit',
          minInterval: 1000,
          maxFrameBytes: 4096,
          update: write,
          finish: async (text) => {
            const result = await write(text)
            this.#record(target, [seg.text(text)], result.messageId)
            return result
          },
          cancel: async () => {
            if (sent && !this.#client.signal.aborted) await this.deleteMessage(sent.messageId)
          },
        }
      },
    }
  }

  interactionProvider(): InteractionProvider {
    const render = async (session: Session, card: InteractionCard, existing?: string) => {
      const { text, entries, reply_markup } = keyboard(card)
      const previous = existing ? this.#keyboards.get(existing) : undefined
      if (card.closed && existing) {
        this.#keyboards.delete(existing)
        if (previous?.persistent || card.persistent) this.#savePersistentKeyboards()
      }
      // A callback can arrive on the polling connection before the send/edit response.
      const active: ActiveKeyboard = {
        entries,
        thread: session.target.thread,
        ...(existing === undefined ? {} : { messageId: existing }),
        ...(card.persistent ? { persistent: true } : {}),
        ...(card.endsAt === undefined ? {} : { endsAt: card.endsAt }),
      }
      for (const key of entries.keys()) this.#pendingButtons.set(key, active)
      try {
        const result = existing
          ? await this.#write(session.target, text, existing, reply_markup)
          : await session.send({ type: 'telegram:keyboard', data: { text, reply_markup } })
        if (!card.closed && (!existing || this.#keyboards.has(existing) || card.persistent)) {
          active.messageId = result.messageId
          this.#keyboards.set(result.messageId, active)
          if (card.persistent) this.#savePersistentKeyboards()
        }
        return result
      } finally {
        for (const key of entries.keys()) this.#pendingButtons.delete(key)
      }
    }
    return {
      canPresent,
      present: (session, card) => render(session, card),
      update: (session, id, card) => render(session, card, id),
      close: async (_session, id) => {
        const existing = this.#keyboards.get(id)
        this.#keyboards.delete(id)
        if (existing?.persistent) this.#savePersistentKeyboards()
        if (this.#client.signal.aborted) return
        await this.#host.invokeApi(
          { bot: this, method: 'telegram.closeKeyboard', args: [id] },
          async ([value]) => {
            return this.#client.call('editMessageReplyMarkup', {
              ...parseMessageKey(z.string().parse(value)),
              reply_markup: { inline_keyboard: [] },
            })
          },
        )
      },
    }
  }

  async callback(query: TelegramCallback) {
    const message = query.message
    let handled = false
    if (message && query.data) {
      const id = String(message.chat.id)
      const messageId = messageKey(id, message.message_id)
      const active = this.#pendingButtons.get(query.data) ?? this.#keyboards.get(messageId)
      const action = active?.entries.get(query.data)
      if (active && action && (!active.messageId || active.messageId === messageId)) {
        const account = { platform, selfId: this.selfId }
        // The callback may omit topic fields. The core still verifies the exact message ID.
        const thread = threadOf(message) ?? active.thread
        handled =
          this.#host.interaction?.({
            ...action,
            messageId,
            eventId: query.id,
            actor: { ...account, userId: String(query.from.id) },
            target: {
              ...account,
              type: message.chat.type === 'private' ? 'private' : 'group',
              id,
              thread,
            },
          }) === 'handled'
      }
    }
    this.#host.logger.debug({ platform, handled, messageId: message?.message_id }, 'Telegram 按钮回调')
    await this.#client.call('answerCallbackQuery', {
      callback_query_id: query.id,
      ...(!handled && { text: '此交互已结束' }),
    })
  }

  mediaReader(): MediaSourceReader {
    const open: NonNullable<MediaSourceReader['open']> = async ({ segment }, { signal, maxBytes }) => {
      const stream = await this.#host.invokeApi(
        { bot: this, method: 'telegram.downloadMedia', args: [segment.data.file] },
        async ([value]) => this.#client.openFile(z.string().min(1).parse(value), signal, maxBytes),
      )
      if (!isStream(stream)) throw new TypeError('无效的 Telegram 媒体流')
      return stream
    }
    return {
      open,
      read: async (source, options) => {
        const stream = await open(source, options)
        const chunks = []
        try {
          for await (const bytes of stream.chunks) chunks.push(bytes)
          return Buffer.concat(chunks)
        } finally {
          await stream.close()
        }
      },
    }
  }

  async getMessage(): Promise<never> {
    throw new UnsupportedError(platform, 'getMessage')
  }
  async sendForward(): Promise<never> {
    throw new UnsupportedError(platform, 'sendForward')
  }
  async getForward(): Promise<never> {
    throw new UnsupportedError(platform, 'getForward')
  }
  async getGroupList(): Promise<never> {
    throw new UnsupportedError(platform, 'getGroupList')
  }
  async getGroupMembers(): Promise<never> {
    throw new UnsupportedError(platform, 'getGroupMembers')
  }
  async muteMember(groupId: string, userId: string, duration: number): Promise<void> {
    this.#assertOnline()
    // Telegram interprets deadlines outside 30 s to 366 days as a permanent restriction.
    if (duration !== 0 && (!Number.isSafeInteger(duration) || duration < 30000 || duration > 366 * 86400000))
      throw new RangeError('Telegram 禁言时间应为 30 秒到 366 天，或 0 解除禁言')
    const user = memberId.parse(userId)
    // Retry-after can exceed the requested duration. Start the clock on each actual request,
    // reserving five seconds of transit time near the permanent restriction threshold.
    const seconds = Math.max(35, Math.ceil(duration / 1000))
    await this.#client.call('restrictChatMember', () => ({
      chat_id: groupId,
      user_id: user,
      permissions: Object.fromEntries(permissions.map((name) => [name, duration === 0])),
      use_independent_chat_permissions: true,
      until_date: duration ? Math.floor(Date.now() / 1000) + seconds : 0,
    }))
  }
  async kickMember(groupId: string, userId: string, options?: { rejectRequest?: boolean }): Promise<void> {
    this.#assertOnline()
    // unbanChatMember also removes current members and allows them to rejoin in a single call.
    await this.#client.call(options?.rejectRequest ? 'banChatMember' : 'unbanChatMember', {
      chat_id: groupId,
      user_id: memberId.parse(userId),
    })
  }
  async setMemberCard(groupId: string, userId: string, card: string): Promise<void> {
    this.#assertOnline()
    if ([...card].length > 16) throw new RangeError('Telegram 成员标签最多 16 个字符')
    await this.#client.call('setChatMemberTag', {
      chat_id: groupId,
      user_id: memberId.parse(userId),
      tag: card,
    })
  }
  async getFriendList(): Promise<never> {
    throw new UnsupportedError(platform, 'getFriendList')
  }
}

function isStream(value: unknown): value is MediaSourceStream {
  return (
    typeof value === 'object' &&
    value !== null &&
    'close' in value &&
    typeof value.close === 'function' &&
    'chunks' in value &&
    typeof value.chunks === 'object' &&
    value.chunks !== null &&
    Symbol.asyncIterator in value.chunks
  )
}

export function isTelegramBot(bot: Bot): bot is TelegramBot {
  return bot instanceof TelegramBotImpl
}
export function isTelegramSession(session: Session): session is TelegramSession {
  return isTelegramBot(session.bot)
}
