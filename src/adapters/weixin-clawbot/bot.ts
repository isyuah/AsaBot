import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AdapterHost } from '../../core/adapter.ts'
import type { Bot, BotCapabilities, SendResult } from '../../core/bot.ts'
import { DeliveryAttempt, type DeliveryCode, DeliveryError } from '../../core/delivery.ts'
import { dispatchContext } from '../../core/dispatch/trace.ts'
import { NotConnectedError, UnsupportedError } from '../../core/errors.ts'
import {
  isSegment,
  MediaError,
  normalizeSendable,
  type Segment,
  type Sendable,
  seg,
} from '../../core/message/index.ts'
import type { MediaReadOptions, MediaReadSource } from '../../core/message/media.ts'
import { WeixinMedia } from './media.ts'
import { WeixinMessages } from './message.ts'
import { errorSchema, IlinkError, type IlinkRequest, platform, sentSchema, typingSchema } from './protocol.ts'

export const weixinCapabilities: BotCapabilities = {
  segments: ['text', 'image', 'video', 'file'],
  textStyles: [],
  actions: [
    'sendPrivate',
    'getSelf',
    'weixin-clawbot.downloadMedia',
    'weixin-clawbot.setTyping',
    'progress.typing',
    'media.read',
    'media.wav',
  ],
}

const maxText = 4000
const formatSchema = z.enum(['original', 'wav']).default('original')
const downloadArgs = z.tuple([z.string().min(1), formatSchema])
const typingArgs = z.tuple([z.string().regex(/^\S+$/).max(512), z.boolean()])
export type ConnectionStore = NonNullable<AdapterHost['connection']>['store']
export const contextKey = (userId: string) => `context:${userId}`

function classifyIlinkSend(
  error: unknown,
): { code: DeliveryCode; platformCode?: number; message?: string } | undefined {
  if (error instanceof DOMException && error.name === 'TimeoutError') return { code: 'DELIVERY_TIMEOUT' }
  if (!(error instanceof IlinkError)) return undefined
  const { httpStatus, platformCode } = error
  if (error.expired)
    return { code: 'NO_BOT_ONLINE', platformCode, message: '微信 ClawBot 授权已失效，请重新扫码' }
  if (httpStatus === 429) return { code: 'RATE_LIMITED' }
  if (httpStatus === 408 || httpStatus === 504) return { code: 'DELIVERY_TIMEOUT' }
  if (platformCode !== undefined || (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500))
    return { code: 'DELIVERY_REJECTED', platformCode }
}

function* splitText(text: string) {
  let offset = 0
  let part = ''
  for (const point of text) {
    if (offset + point.length > maxText) {
      yield part
      offset = 0
      part = ''
    }
    part += point
    offset += point.length
  }
  if (part) yield part
}

export class WeixinBot implements Bot {
  readonly platform = platform
  readonly capabilities = weixinCapabilities
  readonly selfId: string
  #status: Bot['status'] = 'connecting'
  readonly #host: AdapterHost
  readonly #request: IlinkRequest
  readonly #store: ConnectionStore
  readonly #media: WeixinMedia
  readonly #messages: WeixinMessages
  readonly #typing = new Map<string, { count: number; ready: Promise<void> }>()
  readonly #progressProvider: import('../../core/event/progress.ts').ProgressProvider
  readonly #tickets = new Map<string, { ticket: string; expiresAt: number; context: string }>()

  constructor(
    selfId: string,
    host: AdapterHost,
    store: ConnectionStore,
    request: IlinkRequest,
    signal: AbortSignal,
  ) {
    this.selfId = selfId
    this.#host = host
    this.#store = store
    this.#request = request
    this.#media = new WeixinMedia(signal)
    this.#messages = new WeixinMessages(this.#media)
    this.#progressProvider = {
      host,
      signal,
      open: async ({ userId }, options) => {
        options.signal?.throwIfAborted()
        let entry = this.#typing.get(userId)
        if (!entry) {
          entry = { count: 0, ready: this.weixin.setTyping(userId) }
          this.#typing.set(userId, entry)
        }
        const lease = entry
        lease.count++
        let released = false
        const release = async () => {
          if (released) return
          released = true
          if (--lease.count > 0) return
          this.#typing.delete(userId)
          if (!signal.aborted)
            await this.weixin
              .setTyping(userId, false)
              .catch((err: unknown) => host.logger.warn({ err, userId }, '微信输入状态清理失败'))
        }
        try {
          await lease.ready
        } catch (err) {
          lease.count--
          if (lease.count === 0 && this.#typing.get(userId) === lease) this.#typing.delete(userId)
          options.signal?.throwIfAborted()
          host.logger.debug({ err, userId }, '微信输入状态不可用')
          return undefined
        }
        if (options.signal?.aborted) {
          await release()
          options.signal.throwIfAborted()
        }
        return {
          mode: 'typing',
          cancel: release,
        }
      },
    }
  }

  get progressProvider() {
    return this.#progressProvider
  }

  readonly weixin = {
    downloadMedia: async (file: string, format: 'original' | 'wav' = 'original'): Promise<Buffer> => {
      let result: unknown
      try {
        result = await this.#host.invokeApi(
          { bot: this, method: 'weixin-clawbot.downloadMedia', args: [file, format] },
          async (args) => {
            const [handle, output] = downloadArgs.parse(args)
            return this.#media.download(handle, output)
          },
        )
      } catch (error) {
        if (!(error instanceof MediaError)) throw error
        if (error.code === 'EXPIRED') throw new Error('微信媒体已过期或不属于此机器人')
        if (error.code === 'UNSUPPORTED') throw new Error('只有 SILK 语音可转换为 WAV')
        if (error.code === 'TIMEOUT') throw new Error('微信媒体下载已取消或超时')
        throw new Error('微信媒体下载、解密或转码失败')
      }
      if (!Buffer.isBuffer(result)) throw new TypeError('媒体下载必须返回 Buffer')
      return result
    },
    setTyping: async (userId: string, typing = true): Promise<void> => {
      await this.#host.invokeApi(
        { bot: this, method: 'weixin-clawbot.setTyping', args: [userId, typing] },
        async (args) => {
          const [peer, active] = typingArgs.parse(args)
          await this.#setTyping(peer, active)
        },
      )
    },
  }

  incoming(...args: Parameters<WeixinMessages['incoming']>) {
    return this.#messages.incoming(...args)
  }

  async readIncomingMedia(
    source: MediaReadSource,
    options: Required<Pick<MediaReadOptions, 'format' | 'maxBytes' | 'signal'>>,
  ): Promise<Buffer> {
    const handle = source.segment.data.file
    const result = await this.#host.invokeApi(
      {
        bot: this,
        method: 'weixin-clawbot.downloadMedia',
        args: [handle, options.format],
      },
      async (args) => {
        const [value, format] = downloadArgs.parse(args)
        return this.#media.download(value, format, options.signal, options.maxBytes)
      },
    )
    if (!Buffer.isBuffer(result)) throw new TypeError('媒体下载必须返回 Buffer')
    return result
  }

  get status(): Bot['status'] {
    return this.#status
  }

  setStatus(status: 'online' | 'offline'): void {
    if (this.#status === status) return
    this.#status = status
    const fields = {
      id: randomUUID(),
      platform,
      selfId: this.selfId,
      time: Date.now(),
      raw: undefined,
      kind: 'internal' as const,
      bot: this,
    }
    this.#host.emit(
      status === 'online'
        ? { ...fields, name: 'bot.online', status }
        : { ...fields, name: 'bot.offline', status },
    )
  }

  sendPrivate(userId: string, content: Sendable): Promise<SendResult> {
    const attempt = new DeliveryAttempt(this, { type: 'private', id: userId })
    return attempt.run(() => this.#send(attempt, userId, content))
  }

  async #send(attempt: DeliveryAttempt, userId: string, content: Sendable): Promise<SendResult> {
    this.#assertOnline()
    const prepared = await this.#host.prepareOutgoing({
      bot: this,
      target: { type: 'private', id: userId },
      message: normalizeSendable(content),
    })
    if (!Array.isArray(prepared)) return prepared.sent
    const contextToken = this.#context(userId)
    let last: SendResult | undefined
    for (const segment of prepared) {
      if (isSegment(segment, 'text')) {
        for (const text of splitText(segment.data.text)) {
          last = await this.#deliver(
            attempt,
            userId,
            contextToken,
            { type: 1, text_item: { text } },
            seg.text(text),
          )
        }
      } else if (isSegment(segment, 'image') || isSegment(segment, 'video') || isSegment(segment, 'file')) {
        const uploaded = await this.#media.upload(userId, segment, this.#request)
        last = await this.#deliver(attempt, userId, contextToken, uploaded.item, uploaded.segment)
      }
    }
    if (!last) throw new Error('没有可发送的消息内容')
    return last
  }

  async #deliver(
    attempt: DeliveryAttempt,
    userId: string,
    contextToken: string,
    item: object,
    segment: Segment,
  ): Promise<SendResult> {
    this.#assertOnline()
    const clientId = randomUUID()
    const response = await attempt.request(
      () =>
        this.#request('sendmessage', sentSchema, {
          msg: {
            from_user_id: '',
            to_user_id: userId,
            client_id: clientId,
            message_type: 2,
            message_state: 2,
            context_token: contextToken,
            item_list: [item],
          },
        }),
      classifyIlinkSend,
    )
    const messageId = response.message_id ?? clientId
    const sent = attempt.confirm({ messageId })
    this.#messages.remember(userId, messageId, [segment])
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
      messageType: 'private',
      userId,
      ...(context?.active.value && { eventId: context.eventId }),
      message: [segment],
    })
    return sent
  }

  async #setTyping(userId: string, active: boolean): Promise<void> {
    this.#assertOnline()
    const context = this.#context(userId)
    const previous = this.#tickets.get(userId)
    let ticket: string
    if (previous && previous.expiresAt > Date.now() && (!active || previous.context === context)) {
      ticket = previous.ticket
    } else {
      const result = await this.#request(
        'getconfig',
        typingSchema,
        { ilink_user_id: userId, context_token: context },
        10_000,
      )
      ticket = result.typing_ticket
      this.#tickets.delete(userId)
      this.#tickets.set(userId, { ticket, context, expiresAt: Date.now() + 60_000 })
      const first = this.#tickets.keys().next()
      if (this.#tickets.size > 256 && !first.done) this.#tickets.delete(first.value)
    }
    await this.#request(
      'sendtyping',
      errorSchema,
      { ilink_user_id: userId, typing_ticket: ticket, status: active ? 1 : 2 },
      10_000,
    )
  }

  #assertOnline(): void {
    if (this.#status !== 'online') throw new NotConnectedError('微信 ClawBot 未上线')
  }

  #context(userId: string): string {
    const token = this.#store.get<string>(contextKey(userId))
    if (!token)
      throw new DeliveryError(
        { platform, selfId: this.selfId, type: 'private', id: userId },
        {
          code: 'CONVERSATION_UNAVAILABLE',
          message: '请先让对方给这台微信 ClawBot 发送一条消息',
        },
      )
    return token
  }

  async getSelf() {
    return { userId: this.selfId, nickname: this.selfId }
  }

  async sendGroup(): Promise<never> {
    return this.#unsupported('sendGroup')
  }
  async sendForward(): Promise<never> {
    return this.#unsupported('sendForward')
  }
  async getForward(): Promise<never> {
    return this.#unsupported('getForward')
  }
  async deleteMessage(): Promise<never> {
    return this.#unsupported('deleteMessage')
  }
  async getMessage(): Promise<never> {
    return this.#unsupported('getMessage')
  }
  async getGroupList(): Promise<never> {
    return this.#unsupported('getGroupList')
  }
  async getGroupMember(): Promise<never> {
    return this.#unsupported('getGroupMember')
  }
  async getGroupMembers(): Promise<never> {
    return this.#unsupported('getGroupMembers')
  }
  async muteMember(): Promise<never> {
    return this.#unsupported('muteMember')
  }
  async kickMember(): Promise<never> {
    return this.#unsupported('kickMember')
  }
  async setMemberCard(): Promise<never> {
    return this.#unsupported('setMemberCard')
  }
  async getFriendList(): Promise<never> {
    return this.#unsupported('getFriendList')
  }
  async call(action: string): Promise<never> {
    return this.#unsupported(action)
  }

  #unsupported(action: string): never {
    throw new UnsupportedError(platform, action)
  }
}

export function isWeixinClawBot(bot: Bot): bot is WeixinBot {
  return bot instanceof WeixinBot
}
