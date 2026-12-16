import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AdapterHost } from '../../core/adapter.ts'
import type { MessageTarget } from '../../core/bot.ts'
import { type AnyEvent, createSession, type PlatformNoticeEvent } from '../../core/event/index.ts'
import { LruSet } from '../../core/utils/lru.ts'
import type { QQBotImpl } from './bot.ts'
import { platform } from './config.ts'
import { groupEvent } from './groups.ts'
import { interaction, type QQInteraction } from './interactions.ts'
import { address, incoming, indexOfMessage, messageKey, messageSchema, messageTypes } from './message.ts'
import type { Anchor } from './outgoing.ts'

const notice = z.looseObject({
  id: z.string().optional(),
  user_openid: z.string().optional(),
  openid: z.string().optional(),
  group_openid: z.string().optional(),
  member_openid: z.string().optional(),
  op_member_openid: z.string().optional(),
  op_user_id: z.string().optional(),
  bot_openid: z.string().optional(),
  scene_param: z.string().optional(),
  allow_proactive_msg: z.boolean().optional(),
  previous_allow_proactive_msg: z.boolean().optional(),
  recv_msg_setting: z.string().optional(),
  previous_recv_msg_setting: z.string().optional(),
  changes: z.array(z.object({ permission: z.string(), enabled: z.boolean() })).optional(),
  group_member_openid: z.string().optional(),
  guild_id: z.string().optional(),
  channel_id: z.string().optional(),
  timestamp: z.union([z.string(), z.number()]).optional(),
})
const recall = z.object({
  message: z.object({
    id: z.string(),
    channel_id: z.string().optional(),
    guild_id: z.string().optional(),
    author: z.object({ id: z.string() }),
  }),
  op_user: z.object({ id: z.string() }).optional(),
})
export interface QQClawNotice extends PlatformNoticeEvent {
  readonly platform: typeof platform
  readonly raw: z.output<typeof notice>
  readonly eventId?: string
}
export function isQQClawNotice(event: AnyEvent): event is QQClawNotice {
  return event.platform === platform && event.kind === 'notice' && 'platformType' in event
}
export function isQQClawInteraction(
  event: AnyEvent,
): event is QQClawNotice & { platformType: 'INTERACTION_CREATE'; raw: QQInteraction } {
  return isQQClawNotice(event) && event.platformType === 'INTERACTION_CREATE'
}
function eventTime(timestamp?: number | string) {
  if (typeof timestamp === 'number') return timestamp * 1000
  if (timestamp && Number.isFinite(Date.parse(timestamp))) return Date.parse(timestamp)
  return Date.now()
}
const replyEvents = new Set([
  'FRIEND_ADD',
  'C2C_MSG_RECEIVE',
  'GROUP_ADD_ROBOT',
  'GROUP_MSG_RECEIVE',
  'INTERACTION_CREATE',
])

export class QQEvents {
  readonly #seen = new LruSet<string>(16384)
  readonly #bot: QQBotImpl
  readonly #host: AdapterHost
  constructor(bot: QQBotImpl, host: AdapterHost) {
    this.#bot = bot
    this.#host = host
  }
  #duplicate(key: string) {
    if (this.#seen.has(key)) return true
    this.#seen.add(key)
    return false
  }
  #dispatch(event: AnyEvent, anchor?: Anchor) {
    void this.#bot
      .dispatch(event, anchor)
      .catch(() =>
        this.#host.logger.warn({ platform, eventId: event.id, name: event.name }, 'QQ 事件分发失败'),
      )
  }
  receive(type: string, data: unknown, eventId?: string) {
    try {
      if (messageTypes.has(type)) return this.#message(type, data)
      if (!/^[A-Z0-9_]+$/.test(type)) return
      const raw = notice.parse(data)
      const bot = this.#bot
      const click = type === 'INTERACTION_CREATE' ? interaction.parse(raw) : undefined
      if (click?.application_id && click.application_id !== bot.selfId) return
      const key = click?.id ?? eventId
      if (key && this.#duplicate(`${type}:${key}`)) return
      if (click)
        void bot.interactions
          .acknowledge(click, eventId)
          .catch(() => this.#host.logger.warn({ platform, eventId }, 'QQ 按钮回执失败'))
      const channel = raw.channel_id ?? (type.startsWith('CHANNEL_') ? raw.id : undefined)
      const groupId = raw.group_openid || (channel ? `channel:${channel}` : undefined)
      const userId =
        raw.group_member_openid ||
        raw.member_openid ||
        raw.user_openid ||
        raw.openid ||
        click?.data?.resolved?.user_id ||
        raw.op_member_openid
      const target: MessageTarget | undefined = groupId
        ? { type: 'group', id: groupId }
        : userId
          ? { type: 'private', id: userId }
          : undefined
      const anchor = eventId && target && replyEvents.has(type) ? { target, event_id: eventId } : undefined
      const base = {
        kind: 'notice' as const,
        platform,
        bot,
        selfId: bot.selfId,
        raw,
        time: eventTime(raw.timestamp),
      }
      const event: QQClawNotice = {
        ...base,
        id: randomUUID(),
        platform,
        groupId,
        userId,
        eventId,
        operatorId: raw.op_member_openid ?? raw.op_user_id,
        name: `notice.qq_claw.${type.toLowerCase()}`,
        platformType: type,
      }
      this.#dispatch(event, anchor)
      const mapped = groupEvent(bot, type, raw, randomUUID())
      if (mapped) this.#dispatch(mapped, anchor)
      if (['MESSAGE_DELETE', 'PUBLIC_MESSAGE_DELETE', 'DIRECT_MESSAGE_DELETE'].includes(type)) {
        const { message, op_user } = recall.parse(raw)
        const dm = type === 'DIRECT_MESSAGE_DELETE'
        const id = dm ? message.guild_id : message.channel_id
        if (!id) return
        const conversation: MessageTarget = dm
          ? { type: 'private', id: `dm:${id}` }
          : { type: 'group', id: `channel:${id}` }
        this.#dispatch({
          ...base,
          id: randomUUID(),
          name: 'notice.message.recall',
          messageId: messageKey(conversation, message.id),
          groupId: dm ? undefined : conversation.id,
          userId: dm ? conversation.id : message.author.id,
          operatorId: op_user?.id,
        })
      }
    } catch {
      this.#host.logger.warn({ platform, type }, '忽略格式无效的 QQ 事件')
    }
  }
  #message(type: string, data: unknown) {
    const bot = this.#bot
    const host = this.#host
    const value = messageSchema.parse(data)
    const source = address(type, value)
    const { userId } = source
    const target: MessageTarget = { type: source.messageType, id: source.groupId ?? userId }
    const messageId = messageKey(target, value.id)
    const index = indexOfMessage(value, 'msg_idx')
    if (
      host.ignoreSelf &&
      (bot.sentMessageIds.has(messageId) ||
        (value.author.id === bot.botId && bot.botId !== undefined) ||
        userId === bot.selfId)
    )
      return
    if (this.#duplicate(`${messageId}:${index ?? value.msg_seq ?? ''}`)) return
    const message = incoming(type, value, target, bot.media, bot.references, bot.selfId, bot.botId)
    if (!message.length) return
    bot.references.remember(target, messageId, index)
    const actor = { platform, selfId: bot.selfId, userId }
    const { username, member_nickname, member_role } = value.author
    const session = createSession(
      {
        ...source,
        id: randomUUID(),
        platform,
        selfId: bot.selfId,
        time: Date.parse(value.timestamp),
        bot,
        raw: value,
        messageId,
        message,
        sender: {
          userId,
          nickname: username || member_nickname || userId,
          card: member_nickname,
          role: member_role,
        },
        isSuperuser: host.isSuperuser(actor),
        isBotAdmin: host.isBotAdmin(actor),
        sentMessageIds: bot.sentMessageIds,
        mediaReader: bot.media,
        progressProvider: bot.progressProvider(value.id),
        interactionProvider:
          bot.capabilities.actions.includes('interaction.cards') && !target.id.includes(':')
            ? bot.interactions
            : undefined,
      },
      host.sessionServices,
    )
    this.#dispatch(session, { target, msg_id: value.id })
  }
}
