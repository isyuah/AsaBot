import { AsyncLocalStorage } from 'node:async_hooks'
import { randomInt, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AdapterHost } from '../../core/adapter.ts'
import type { Bot, BotCapabilities, MessageTarget, SendResult } from '../../core/bot.ts'
import { DeliveryAttempt } from '../../core/delivery.ts'
import { dispatchContext } from '../../core/dispatch/trace.ts'
import { NotConnectedError, UnsupportedError } from '../../core/errors.ts'
import type { AnyEvent, Session } from '../../core/event/index.ts'
import type { ProgressProvider } from '../../core/event/progress.ts'
import type { InteractionProvider } from '../../core/interaction/types.ts'
import { type Message, normalizeSendable, type Sendable, seg } from '../../core/message/index.ts'
import { LruSet } from '../../core/utils/lru.ts'
import { classifySend, type QQClient } from './client.ts'
import { platform, type QQClawConfig } from './config.ts'
import { QQGroups } from './groups.ts'
import { QQInteractions } from './interactions.ts'
import { QQMedia } from './media.ts'
import { destination, messageKey, parseMessageKey, type QQMessage, References } from './message.ts'
import { type Anchor, anchorFields, outgoing, payload, type Receipt, receipt } from './outgoing.ts'

export const qqClawCapabilities: BotCapabilities = {
  segments: [
    'text',
    'markdown',
    'reply',
    'at',
    'button',
    'image',
    'video',
    'file',
    'audio',
    'face',
    'qq_claw:card',
    'qq_claw:keyboard',
    'qq_claw:wakeup',
    'qq_claw:ark',
    'qq_claw:embed',
  ],
  textStyles: ['bold', 'italic', 'strike'],
  actions: [
    'sendPrivate',
    'sendGroup',
    'getSelf',
    'call',
    'deleteMessage',
    'getGroupMember',
    'getGroupMembers',
    'muteMember',
    'kickMember',
    'media.read',
    'media.wav',
    'progress.stream',
    'progress.typing',
    'interaction.cards',
    'qq_claw.stream',
    'qq_claw.typing',
  ],
}
export interface QQClawBot extends Bot {
  readonly platform: typeof platform
  readonly botId?: string
}
export interface QQClawSession extends Session {
  readonly platform: typeof platform
  readonly bot: QQClawBot
  readonly raw: QQMessage
  /** 使用当前群消息的回复额度私聊发送者。 */
  replyPrivate?(content: Sendable): Promise<SendResult>
}
const profile = z.object({
  id: z.string().optional(),
  username: z.string().optional(),
  avatar: z.string().optional(),
})

export class QQBotImpl extends QQGroups implements QQClawBot {
  readonly platform = platform
  readonly selfId: string
  readonly capabilities: BotCapabilities
  readonly sentMessageIds = new LruSet<string>(8192)
  readonly references = new References()
  readonly media: QQMedia
  readonly interactions: QQInteractions
  readonly #host: AdapterHost
  readonly #client: QQClient
  readonly #config: QQClawConfig
  readonly #anchors = new AsyncLocalStorage<Anchor>()
  readonly #events = new Map<string, Anchor>()
  #sequence = randomInt(1, 65536)
  #status: Bot['status'] = 'connecting'
  #profile: z.output<typeof profile> = {}

  constructor(config: QQClawConfig, host: AdapterHost, client: QQClient) {
    super(client)
    this.#config = config
    this.selfId = config.appId
    this.#client = client
    this.#host = host
    this.media = new QQMedia(client, config.maxMediaBytes)
    const buttons =
      config.buttons && (config.transport === 'webhook' || config.intents.includes('interactions'))
    this.capabilities = {
      ...qqClawCapabilities,
      actions: qqClawCapabilities.actions.filter((action) => {
        if (action === 'interaction.cards') return buttons
        if (action.startsWith('progress.')) return action === `progress.${config.progress}`
        return true
      }),
    }
    this.interactions = new QQInteractions(host, client, this.selfId, (session, event_id, send) =>
      this.#anchors.run({ target: session.target, event_id }, send),
    )
  }
  get status() {
    return this.#status
  }
  get nickname() {
    return this.#profile.username
  }
  get avatar() {
    return this.#profile.avatar
  }
  interactionProvider(): InteractionProvider | undefined {
    return this.capabilities.actions.includes('interaction.cards') ? this.interactions : undefined
  }
  get botId() {
    return this.#profile.id
  }
  setStatus(status: 'online' | 'offline', user?: unknown) {
    if (user) this.#profile = profile.parse(user)
    if (status === this.#status) return
    this.#status = status
    const event = {
      id: randomUUID(),
      kind: 'internal' as const,
      platform,
      bot: this,
      selfId: this.selfId,
      raw: undefined,
      time: Date.now(),
    }
    this.#host.emit(
      status === 'online'
        ? { ...event, name: 'bot.online', status }
        : { ...event, name: 'bot.offline', status },
    )
  }
  async getSelf() {
    return {
      userId: this.selfId,
      nickname: this.nickname || this.selfId,
      avatar: this.avatar,
      botId: this.botId,
    }
  }
  override async getGroupMember(groupId: string, userId: string) {
    this.#online()
    if (userId !== this.selfId) return super.getGroupMember(groupId, userId)
    const info = await this.botState(groupId)
    return {
      ...info,
      groupId,
      userId,
      nickname: this.nickname ?? this.selfId,
      role: info.member_role,
      avatar: this.avatar,
    }
  }
  #online() {
    if (this.status !== 'online') throw new NotConnectedError('QQ 机器人未上线')
  }
  #next() {
    this.#sequence = (this.#sequence % 65535) + 1
    return this.#sequence
  }

  async call(action: string, params?: Record<string, unknown>) {
    this.#online()
    if (action === 'uploadMaterial') {
      const { file, name } = z.object({ file: z.string().min(1), name: z.string().optional() }).parse(params)
      return this.media.material(seg.file(file, { name }))
    }
    const match = /^(GET|POST|PUT|PATCH|DELETE) (\/[\w@-][^\s#\\]*)$/.exec(action)
    const method = match?.[1]
    const path = match?.[2]
    if (!method || !path || new URL(path, 'https://api.bot.qq.com').pathname.startsWith('/app/'))
      throw new UnsupportedError(platform, 'call')
    if (method === 'GET' && params) {
      const query = new URLSearchParams()
      for (const [key, value] of Object.entries(params)) query.append(key, String(value))
      return this.#client.request(method, path + (path.includes('?') ? '&' : '?') + query.toString())
    }
    return this.#client.request(method, path, params)
  }
  async deleteMessage(key: string) {
    this.#online()
    const { target, id } = parseMessageKey(key)
    await this.#client.request('DELETE', `${destination(target).path}/${encodeURIComponent(id)}`)
    this.sentMessageIds.delete(key)
  }

  async dispatch(event: AnyEvent, anchor?: Anchor) {
    if (!anchor) return this.#host.emit(event)
    if (event.kind === 'message') {
      const send = event.send
      // A retained Session must keep its own origin even after dispatch ends.
      event.send = (content) => {
        const current = this.#anchors.getStore()
        const source = current?.event_id && current.target === event.target ? current : anchor
        return this.#anchors.run(source, send, content)
      }
      if (event.messageType === 'group' && !destination(event.target).guild && anchor.msg_id) {
        const source: Anchor = { target: { type: 'private', id: event.userId }, msg_id: anchor.msg_id }
        Object.assign(event, {
          replyPrivate: (content: Sendable) =>
            this.#anchors.run(source, () => this.sendPrivate(event.userId, content)),
        })
      }
    }
    this.#events.set(event.id, anchor)
    try {
      await this.#host.emit(event)
    } finally {
      this.#events.delete(event.id)
    }
  }
  sendPrivate(id: string, content: Sendable) {
    return this.#send({ type: 'private', id }, content)
  }
  sendGroup(id: string, content: Sendable) {
    return this.#send({ type: 'group', id }, content)
  }
  #send(target: MessageTarget, content: Sendable) {
    const attempt = new DeliveryAttempt(this, target)
    return attempt.run(async () => {
      this.#online()
      const context = dispatchContext.getStore()
      const source =
        this.#anchors.getStore() ?? (context?.active.value ? this.#events.get(context.eventId) : undefined)
      const anchor =
        source?.target.type === target.type && source.target.id === target.id ? source : undefined
      const message = await this.#host.prepareOutgoing({
        bot: this,
        target,
        message: normalizeSendable(content),
      })
      if (!Array.isArray(message)) return message.sent
      const { path } = destination(target)
      let sent: SendResult | undefined
      for (const part of outgoing(message, target, this.references)) {
        const body = await payload(part, target, this.media, anchor, this.#next(), context?.signal)
        this.#online()
        const response = await attempt.request(
          async () => receipt.parse(await this.#client.request('POST', path, body, context?.signal)),
          classifySend,
        )
        sent = attempt.confirm(this.#record(target, response, part.message))
      }
      if (!sent) throw new Error('没有可发送的 QQ 消息内容')
      return sent
    })
  }
  #record(target: MessageTarget, response: Receipt, message: Message) {
    const messageId = messageKey(target, response.id)
    this.references.remember(target, messageId, response.ext_info?.ref_idx)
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
      ...(target.type === 'group' ? { groupId: target.id } : { userId: target.id }),
      ...(context?.active.value && { eventId: context.eventId }),
      message,
    })
    return { messageId }
  }
  progressProvider(msg_id: string): ProgressProvider {
    const client = this.#client
    return {
      host: this.#host,
      signal: client.signal,
      open: async ({ target }, options) => {
        if (target.type !== 'private' || destination(target).guild || this.#config.progress === 'final')
          return
        const path = destination(target).path
        let fields = anchorFields({ target, msg_id }, this.#next())
        const attempt = new DeliveryAttempt(this, target)
        if (this.#config.progress === 'typing') {
          await this.#host.invokeApi({ bot: this, method: 'qq_claw.typing', args: [] }, () =>
            client.request(
              'POST',
              path,
              { ...fields, msg_type: 6, input_notify: { input_type: 1, input_second: 60 } },
              options.signal,
            ),
          )
          return {
            mode: 'typing',
            async cancel() {
              /* QQ 自动结束输入状态。 */
            },
          }
        }
        let index = 0
        let previous: Receipt | undefined
        let prefix = ''
        let done = false
        const format = options.format ?? 'text'
        const discard = async () => {
          if (!previous || done || client.signal.aborted) return
          const id = previous.id
          previous = undefined
          await this.deleteMessage(messageKey(target, id))
        }
        const write = async (text: string, finish: boolean) => {
          this.#online()
          // QQ locks the prefix already displayed. A new snapshot can replace a
          // placeholder only after its withdrawal is confirmed.
          if (previous && !text.startsWith(prefix)) {
            await discard()
            fields = anchorFields({ target, msg_id }, this.#next())
            index = 0
          }
          const response = receipt.parse(
            await this.#host.invokeApi(
              { bot: this, method: 'qq_claw.stream', args: [text] },
              async ([value]) => {
                const body = {
                  ...fields,
                  input_mode: 'replace',
                  input_state: finish ? 10 : 1,
                  index,
                  content_type: format,
                  content_raw: z.string().parse(value),
                  stream_msg_id: previous?.id,
                }
                return attempt.request(
                  async () =>
                    receipt.parse(
                      await client.request(
                        'POST',
                        path.replace(/\/messages$/, '/stream_messages'),
                        body,
                        options.signal,
                      ),
                    ),
                  classifySend,
                )
              },
            ),
          )
          previous = response
          prefix = text
          index++
          if (finish) {
            done = true
            return this.#record(target, response, [
              format === 'markdown' ? seg.markdown(text) : seg.text(text),
            ])
          }
          const messageId = messageKey(target, response.id)
          this.sentMessageIds.add(messageId)
          return { messageId }
        }
        return {
          mode: 'stream',
          minInterval: 300,
          update: (text) => write(text, false),
          finish: (text) => write(text, true),
          cancel: discard,
        }
      },
    }
  }
  async getMessage(): Promise<never> {
    throw new UnsupportedError(platform, 'getMessage')
  }
  async getForward(): Promise<never> {
    throw new UnsupportedError(platform, 'getForward')
  }
  async sendForward(): Promise<never> {
    throw new UnsupportedError(platform, 'sendForward')
  }
  async getGroupList(): Promise<never> {
    throw new UnsupportedError(platform, 'getGroupList')
  }
  async setMemberCard(): Promise<never> {
    throw new UnsupportedError(platform, 'setMemberCard')
  }
  async getFriendList(): Promise<never> {
    throw new UnsupportedError(platform, 'getFriendList')
  }
}
export function isQQClawBot(bot: Bot): bot is QQClawBot {
  return bot instanceof QQBotImpl
}
export function isQQClawSession(session: Session): session is QQClawSession {
  return isQQClawBot(session.bot)
}
