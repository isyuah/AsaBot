import { z } from 'zod'
import type { MessageTarget } from '../../core/bot.ts'
import { type Message, seg } from '../../core/message/index.ts'
import { openid } from './config.ts'
import { attachmentSchema, type QQMedia } from './media.ts'

export const messageTypes = new Set([
  'C2C_MESSAGE_CREATE',
  'GROUP_AT_MESSAGE_CREATE',
  'GROUP_MESSAGE_CREATE',
  'AT_MESSAGE_CREATE',
  'MESSAGE_CREATE',
  'DIRECT_MESSAGE_CREATE',
])
const author = z.looseObject({
  id: z.string().optional(),
  user_openid: z.string().optional(),
  member_openid: z.string().optional(),
  username: z.string().optional(),
  member_nickname: z.string().optional(),
  member_role: z.enum(['owner', 'admin', 'member']).optional(),
  bot: z.boolean().optional(),
  avatar: z.string().optional(),
})
const element = z.looseObject({
  msg_idx: z.string().optional(),
  content: z.string().optional(),
  attachments: z.array(attachmentSchema).optional(),
  ark_data: z.record(z.string(), z.unknown()).optional(),
})
export const messageSchema = element.extend({
  id: z.string().min(1),
  timestamp: z.string().refine((time) => Number.isFinite(Date.parse(time))),
  author,
  group_openid: openid.optional(),
  guild_id: openid.optional(),
  channel_id: openid.optional(),
  message_type: z.int().optional(),
  msg_seq: z.int().optional(),
  mentions: z
    .array(author.extend({ is_you: z.boolean().optional(), scope: z.string().optional() }))
    .optional(),
  message_scene: z
    .object({
      source: z.string().optional(),
      ext: z
        .array(z.string())
        .transform((values) => values.filter((value) => /^(?:ref_)?msg_idx=/.test(value)))
        .optional(),
    })
    .optional(),
  msg_elements: z.array(element).optional(),
  message_reference: z.object({ message_id: z.string() }).optional(),
})
export type QQMessage = z.output<typeof messageSchema>

export function address(type: string, value: QQMessage) {
  const user = value.author
  if (type === 'C2C_MESSAGE_CREATE')
    return { messageType: 'private' as const, userId: openid.parse(user.user_openid || user.id) }
  if (type.startsWith('GROUP_'))
    return {
      messageType: 'group' as const,
      groupId: openid.parse(value.group_openid),
      userId: openid.parse(user.member_openid || user.id),
    }
  if (type === 'DIRECT_MESSAGE_CREATE')
    return { messageType: 'private' as const, userId: `dm:${openid.parse(value.guild_id)}` }
  return {
    messageType: 'group' as const,
    groupId: `channel:${openid.parse(value.channel_id)}`,
    userId: openid.parse(user.id),
  }
}

export function destination(target: MessageTarget) {
  const { type, id } = target
  if (type === 'group' && id.startsWith('channel:'))
    return { guild: true, path: `/channels/${openid.parse(id.slice(8))}/messages` }
  if (type === 'private' && id.startsWith('dm:'))
    return { guild: true, path: `/dms/${openid.parse(id.slice(3))}/messages` }
  return { guild: false, path: `/v2/${type === 'group' ? 'groups' : 'users'}/${openid.parse(id)}/messages` }
}
export function messageKey(target: MessageTarget, id: string) {
  return `${target.type}:${encodeURIComponent(target.id)}:${encodeURIComponent(id)}`
}
export function parseMessageKey(key: string) {
  const [type, id, message] = z
    .tuple([z.enum(['private', 'group']), z.string().min(1), z.string().min(1)])
    .parse(key.split(':'))
  return { target: { type, id: decodeURIComponent(id) }, id: decodeURIComponent(message) }
}

// QQ uses different identifiers for quoting, passive replies and recall.
export class References {
  readonly #keys = new Map<string, string>()
  readonly #refs = new Map<string, string>()
  remember(target: MessageTarget, key: string, ref?: string) {
    if (!ref) return
    const index = messageKey(target, ref)
    const oldKey = this.#keys.get(index)
    if (oldKey) this.#refs.delete(oldKey)
    const oldRef = this.#refs.get(key)
    if (oldRef) this.#keys.delete(messageKey(target, oldRef))
    this.#keys.set(index, key)
    this.#refs.set(key, ref)
    if (this.#keys.size > 8192) {
      const first = this.#keys.entries().next()
      if (!first.done) {
        this.#keys.delete(first.value[0])
        this.#refs.delete(first.value[1])
      }
    }
  }
  key(target: MessageTarget, ref: string) {
    return this.#keys.get(messageKey(target, ref)) ?? messageKey(target, ref)
  }
  quote(target: MessageTarget, key: string) {
    const parsed = parseMessageKey(key)
    if (target.type !== parsed.target.type || target.id !== parsed.target.id)
      throw new Error('QQ 引用消息与目标会话不一致')
    if (destination(target).guild || /^(?:REFIDX|TMP)_/.test(parsed.id)) return parsed.id
    return this.#refs.get(key)
  }
}

export function indexOfMessage(value: QQMessage, key: 'msg_idx' | 'ref_msg_idx') {
  return value.message_scene?.ext?.find((entry) => entry.startsWith(`${key}=`))?.slice(key.length + 1)
}
function parts(
  value: z.output<typeof element>,
  media: QQMedia,
  mentions: Map<string, string>,
  guild: boolean,
): Message {
  const result: Message = []
  const text = value.content ?? ''
  const plain = (value: string) =>
    seg.text(guild ? value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&') : value)
  let offset = 0
  for (const match of text.matchAll(
    /<@!?([\w-]+)>|<qqbot-at-user\s+id="([\w-]+)"\s*\/>|<qqbot-at-everyone\s*\/>|<emoji:(\d+)>|<faceType=\d+,faceId="?(\d+)"?[^>]*>/g,
  )) {
    if (match.index > offset) result.push(plain(text.slice(offset, match.index)))
    const face = match[3] ?? match[4]
    const id = match[1] ?? match[2] ?? 'all'
    result.push(face ? seg.face(face) : seg.at(mentions.get(id) ?? id))
    offset = match.index + match[0].length
  }
  if (offset < text.length) result.push(plain(text.slice(offset)))
  for (const attachment of value.attachments ?? []) result.push(media.remember(attachment))
  if (value.ark_data) result.push({ type: 'qq_claw:ark', data: value.ark_data })
  return result
}

export function incoming(
  type: string,
  value: QQMessage,
  target: MessageTarget,
  media: QQMedia,
  refs: References,
  selfId: string,
  botId?: string,
) {
  const result: Message = []
  const mentions = new Map([[selfId, selfId]])
  if (botId) mentions.set(botId, selfId)
  for (const who of value.mentions ?? []) {
    const id = who.member_openid || who.id
    if (id && who.is_you) mentions.set(id, selfId)
  }
  const elements = value.msg_elements ?? []
  const { guild } = destination(target)
  const ref =
    indexOfMessage(value, 'ref_msg_idx') ||
    value.message_reference?.message_id ||
    (value.message_type === 103 ? elements[0]?.msg_idx : undefined)
  if (ref) {
    const quote = seg.reply(refs.key(target, ref))
    const original = elements.find((item) => item.msg_idx === ref) ?? elements.find((item) => !item.msg_idx)
    if (original) quote.data.message = parts(original, media, mentions, guild)
    result.push(quote)
  }
  const body = parts(value, media, mentions, guild)
  if (!ref && (value.message_type === 101 || value.message_type === 102)) {
    for (const item of elements) body.push(...parts(item, media, mentions, guild))
  }
  if (
    (type === 'GROUP_AT_MESSAGE_CREATE' ||
      type === 'AT_MESSAGE_CREATE' ||
      value.mentions?.some((item) => item.is_you)) &&
    !body.some((item) => item.type === 'at' && item.data.id === selfId)
  )
    result.push(seg.at(selfId))
  result.push(...body)
  return result
}
