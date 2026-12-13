import { randomUUID } from 'node:crypto'
import type { AdapterHost } from '../../core/adapter.ts'
import type { MemberNoticeEvent, PlatformNoticeEvent } from '../../core/event/index.ts'
import { LruSet } from '../../core/utils/lru.ts'
import type { TelegramBotImpl } from './bot.ts'
import { platform } from './config.ts'
import { messageKey, type TelegramMessage, threadOf } from './incoming.ts'
import type { TelegramUpdate, TelegramUpdateType } from './updates.ts'

type Membership = NonNullable<TelegramUpdate['chat_member']>
type ChatMember = Membership['new_chat_member']
type MemberChange = Pick<MemberNoticeEvent, 'groupId' | 'userId' | 'operatorId' | 'raw' | 'time'>

// All these fields are validated by the matching update schema. Keep the chat of a callback's
// source message separate from its actor, and the affected member separate from the operator.
interface EventContext {
  [field: string]: unknown
  sender_chat?: { id: number }
  from?: { id: number }
  user?: { id: number }
  actor_chat?: { id: number }
  voter_chat?: { id: number }
  chat?: TelegramMessage['chat']
  message_id?: number
  date?: number
  edit_date?: number
}

function present(member: ChatMember) {
  if (member.status === 'restricted') return member.is_member === true
  return member.status !== 'left' && member.status !== 'kicked'
}

function admin(member: ChatMember) {
  return member.status === 'creator' || member.status === 'administrator'
}

function muted(member: ChatMember) {
  return member.status === 'restricted' && member.can_send_messages === false
}

export class TelegramEvents {
  readonly #host: AdapterHost
  readonly #bot: TelegramBotImpl
  readonly #changes = new LruSet<string>(4096)

  constructor(host: AdapterHost, bot: TelegramBotImpl) {
    this.#host = host
    this.#bot = bot
  }

  #base(raw: unknown, time: number) {
    return { id: randomUUID(), platform, bot: this.#bot, selfId: this.#bot.selfId, time, raw }
  }

  #presence(change: MemberChange, joining: boolean, reason: string) {
    // Telegram can send a service message and a ChatMemberUpdated for the same action in either order.
    const key = `${change.groupId}:${change.userId}:${change.time}`
    if (this.#changes.has(`${key}:${joining}`)) return
    this.#changes.delete(`${key}:${!joining}`)
    this.#changes.add(`${key}:${joining}`)
    const base = { ...this.#base(change.raw, change.time), kind: 'notice' as const, ...change }
    this.#host.emit(
      joining
        ? { ...base, name: 'notice.member.join', joinType: reason }
        : { ...base, name: 'notice.member.leave', reason },
    )
  }

  service(message: TelegramMessage) {
    const operatorId = message.from && String(message.from.id)
    const base = { raw: message, time: message.date * 1000, groupId: String(message.chat.id), operatorId }
    for (const user of message.new_chat_members ?? []) {
      const userId = String(user.id)
      this.#presence({ ...base, userId }, true, operatorId && operatorId !== userId ? 'invite' : 'join')
    }
    if (message.left_chat_member) {
      const userId = String(message.left_chat_member.id)
      this.#presence({ ...base, userId }, false, operatorId && operatorId !== userId ? 'kick' : 'leave')
    }
  }

  #membership(raw: Membership) {
    if (raw.chat.type === 'private') return
    const before = raw.old_chat_member
    const after = raw.new_chat_member
    const userId = String(after.user.id)
    const operatorId = String(raw.from.id)
    const change = { raw, time: raw.date * 1000, groupId: String(raw.chat.id), userId, operatorId }
    if (present(before) !== present(after)) {
      if (present(after)) {
        const reason = raw.via_join_request
          ? 'approve'
          : raw.invite_link || operatorId !== userId
            ? 'invite'
            : 'join'
        this.#presence(change, true, reason)
      } else {
        this.#presence(change, false, after.status === 'kicked' || operatorId !== userId ? 'kick' : 'leave')
      }
      return
    }
    if (!present(after)) return
    if (admin(before) !== admin(after)) {
      this.#host.emit({
        ...this.#base(raw, change.time),
        ...change,
        kind: 'notice',
        name: 'notice.member.role',
        role: admin(after) ? 'admin' : 'member',
      })
    }
    if (muted(after) && (!muted(before) || before.until_date !== after.until_date)) {
      const duration = after.until_date ? Math.max(0, after.until_date - raw.date) * 1000 : 0
      this.#host.emit({
        ...this.#base(raw, change.time),
        ...change,
        kind: 'notice',
        name: 'notice.member.mute',
        duration,
      })
    } else if (muted(before) && !muted(after)) {
      this.#host.emit({
        ...this.#base(raw, change.time),
        ...change,
        kind: 'notice',
        name: 'notice.member.unmute',
      })
    }
  }

  dispatch(updateId: number, type: TelegramUpdateType, update: TelegramUpdate) {
    const raw: EventContext | undefined = update[type]
    if (!raw) throw new Error('Telegram 更新缺少载荷')
    const member = update.chat_member ?? update.my_chat_member
    const request = update.chat_join_request
    const message =
      update.message ??
      update.channel_post ??
      update.edited_message ??
      update.edited_channel_post ??
      update.business_message ??
      update.edited_business_message ??
      update.guest_message
    const origin = message ?? update.callback_query?.message
    const target = origin ?? raw
    const chat = target.chat
    const actor =
      member?.new_chat_member.user ??
      raw.sender_chat ??
      raw.from ??
      raw.user ??
      raw.actor_chat ??
      raw.voter_chat ??
      update.chat_boost?.boost.source.user ??
      update.removed_chat_boost?.source.user ??
      (chat?.type === 'private' || (message && chat?.type === 'channel') ? chat : undefined)
    const date =
      raw.edit_date ?? raw.date ?? update.chat_boost?.boost.add_date ?? update.removed_chat_boost?.remove_date
    const notice: PlatformNoticeEvent & {
      updateId: string
      messageId?: string
      thread?: ReturnType<typeof threadOf>
    } = {
      ...this.#base(raw, date === undefined ? Date.now() : date * 1000),
      kind: 'notice',
      name: `notice.telegram.${type}`,
      platformType: type,
      updateId: String(updateId),
      userId: actor && String(actor.id),
      operatorId: member && String(member.from.id),
      groupId: chat && chat.type !== 'private' ? String(chat.id) : undefined,
      messageId: chat && target.message_id !== undefined ? messageKey(chat.id, target.message_id) : undefined,
      thread: origin && threadOf(origin),
    }
    this.#host.emit(notice)
    if (member) this.#membership(member)
    if (request) {
      const params = { chat_id: request.chat.id, user_id: request.from.id }
      const respond = async (result: 'approve' | 'decline') => {
        if (request.query_id) {
          await this.#bot.call('answerChatJoinRequestQuery', {
            chat_join_request_query_id: request.query_id,
            result,
          })
        } else {
          await this.#bot.call(`${result}ChatJoinRequest`, params)
        }
      }
      this.#host.emit({
        ...this.#base(request, request.date * 1000),
        kind: 'request',
        name: 'request.group.join',
        groupId: String(request.chat.id),
        userId: String(request.from.id),
        comment: request.bio ?? '',
        approve: () => respond('approve'),
        reject: () => respond('decline'),
      })
    }
  }
}
