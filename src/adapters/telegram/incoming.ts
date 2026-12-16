import { z } from 'zod'
import type { MessageThread } from '../../core/bot.ts'
import { type Message, seg } from '../../core/message/index.ts'

export const userSchema = z.looseObject({
  id: z.int().positive(),
  is_bot: z.boolean(),
  first_name: z.string(),
  last_name: z.string().optional(),
  username: z.string().optional(),
})
export const selfSchema = userSchema.extend({ is_bot: z.literal(true), username: z.string().min(1) })
export type TelegramSelf = z.output<typeof selfSchema>

const attachment = z.looseObject({
  file_id: z.string().regex(/^[\w-]+$/),
  file_name: z.string().optional(),
  file_size: z.int().nonnegative().optional(),
  mime_type: z.string().optional(),
})
const entities = z.array(
  z.looseObject({
    type: z.string(),
    offset: z.int().nonnegative(),
    length: z.int().positive(),
    user: userSchema.optional(),
  }),
)
export const chatSchema = z.looseObject({
  id: z.int(),
  type: z.enum(['private', 'group', 'supergroup', 'channel']),
  title: z.string().optional(),
  is_direct_messages: z.boolean().optional(),
})
export const pollSchema = z.looseObject({
  id: z.string(),
  question: z.string(),
  options: z.array(
    z.looseObject({
      text: z.string(),
      voter_count: z.int().nonnegative(),
      persistent_id: z.string().optional(),
    }),
  ),
  total_voter_count: z.int().nonnegative(),
  is_closed: z.boolean(),
  is_anonymous: z.boolean(),
  type: z.string(),
  allows_multiple_answers: z.boolean(),
})
const locationSchema = z.looseObject({ latitude: z.number(), longitude: z.number() })
const content = z.looseObject({
  message_id: z.int().nonnegative(),
  date: z.int().nonnegative(),
  chat: chatSchema,
  from: userSchema.optional(),
  sender_chat: z.looseObject({ id: z.int(), title: z.string().optional() }).optional(),
  direct_messages_topic: z
    .looseObject({ topic_id: z.int().positive(), user: userSchema.optional() })
    .optional(),
  edit_date: z.int().nonnegative().optional(),
  media_group_id: z.string().optional(),
  guest_query_id: z.string().optional(),
  business_connection_id: z.string().optional(),
  is_topic_message: z.boolean().optional(),
  message_thread_id: z.int().positive().optional(),
  text: z.string().optional(),
  caption: z.string().optional(),
  entities: entities.optional(),
  caption_entities: entities.optional(),
  photo: z.array(attachment).optional(),
  audio: attachment.optional(),
  voice: attachment.optional(),
  video: attachment.optional(),
  video_note: attachment.optional(),
  animation: attachment.optional(),
  document: attachment.optional(),
  sticker: attachment.optional(),
  live_photo: attachment.extend({ photo: z.array(attachment).optional() }).optional(),
  new_chat_members: z.array(userSchema).optional(),
  left_chat_member: userSchema.optional(),
  poll: pollSchema.optional(),
  contact: z
    .looseObject({
      phone_number: z.string(),
      first_name: z.string(),
      last_name: z.string().optional(),
      user_id: z.int().optional(),
    })
    .optional(),
  location: locationSchema.optional(),
  venue: z.looseObject({ location: locationSchema, title: z.string(), address: z.string() }).optional(),
  dice: z.looseObject({ emoji: z.string(), value: z.int() }).optional(),
  web_app_data: z.looseObject({ data: z.string(), button_text: z.string() }).optional(),
})
export const messageSchema = content.extend({ reply_to_message: content.optional() })
export type TelegramMessage = z.output<typeof messageSchema>
export const callbackSchema = z.looseObject({
  id: z.string().min(1),
  from: userSchema,
  message: content.optional(),
  data: z.string().optional(),
  inline_message_id: z.string().optional(),
  game_short_name: z.string().optional(),
})
export type TelegramCallback = z.output<typeof callbackSchema>

export function nameOf(user: z.output<typeof userSchema>): string {
  return [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || String(user.id)
}

export function messageKey(chat: number | string, id: number): string {
  return `${chat}:${id}`
}

export function parseMessageKey(key: string): { chat_id: string; message_id: number } {
  const match = /^(-?\d+):(\d+)$/.exec(key)
  if (!match?.[1] || !Number.isSafeInteger(Number(match[2]))) throw new TypeError('无效的 Telegram 消息 ID')
  return { chat_id: match[1], message_id: Number(match[2]) }
}

export function threadOf(message: TelegramMessage): MessageThread | undefined {
  const direct = message.direct_messages_topic
  if (direct) {
    const id = `dm:${direct.topic_id}`
    return { id, rootMessageId: `${message.chat.id}:${id}` }
  }
  // Ordinary replies can also carry message_thread_id, but are not forum topics.
  if (!message.is_topic_message || !message.message_thread_id) return undefined
  const id = message.message_thread_id
  return { id: String(id), rootMessageId: messageKey(message.chat.id, id) }
}

function segments(message: TelegramMessage, self: TelegramSelf, quoted = false): Message | undefined {
  const result: Message = []
  const text = message.text ?? message.caption ?? ''
  const username = self.username.toLowerCase()
  const command = quoted ? null : /^(\/[a-z\d_]+)@(\w+)(?=\s|$)/i.exec(text)
  if (command && command[2]?.toLowerCase() !== username) return undefined
  let cursor = 0
  let first = ''
  if (command) {
    result.push(seg.at(String(self.id)))
    first = command[1] ?? ''
    cursor = command[0].length
  }
  for (const entity of message.entities ?? message.caption_entities ?? []) {
    if (entity.offset < cursor || entity.offset + entity.length > text.length) continue
    const value = text.slice(entity.offset, entity.offset + entity.length)
    const id =
      entity.type === 'text_mention'
        ? entity.user?.id
        : entity.type === 'mention' && value.toLowerCase() === `@${username}`
          ? self.id
          : undefined
    if (id === undefined) continue
    const prefix = first + text.slice(cursor, entity.offset)
    if (prefix) result.push(seg.text(prefix))
    result.push(seg.at(String(id)))
    first = ''
    cursor = entity.offset + entity.length
  }
  const suffix = first + text.slice(cursor)
  if (suffix) result.push(seg.text(suffix))
  const attachments = [
    ['image', message.live_photo?.photo?.at(-1) ?? message.photo?.at(-1), 'photo'],
    ['video', message.live_photo, 'live_photo'],
    ['audio', message.voice, 'voice'],
    ['audio', message.audio, 'audio'],
    ['video', message.live_photo ? undefined : message.video, 'video'],
    ['video', message.video_note, 'video_note'],
    ['file', message.sticker, 'sticker'],
    ...(message.animation
      ? [['video', message.animation, 'animation'] as const]
      : [['file', message.document, 'document'] as const]),
  ] as const
  for (const [type, item, kind] of attachments) {
    if (!item) continue
    result.push({
      type,
      data: {
        file: item.file_id,
        telegramKind: kind,
        ...(kind === 'live_photo' && {
          telegramPhoto: message.live_photo?.photo?.at(-1)?.file_id ?? message.photo?.at(-1)?.file_id,
        }),
        ...(item.file_size !== undefined && { size: item.file_size }),
        ...(item.file_name && { name: item.file_name }),
        ...(item.mime_type && { mime_type: item.mime_type }),
        ...(kind === 'photo' && { mime_type: 'image/jpeg' }),
      },
    })
  }
  for (const key of ['poll', 'contact', 'venue', 'location', 'dice', 'web_app_data'] as const) {
    if (key === 'location' && message.venue) continue
    const data = message[key]
    if (data) result.push({ type: `telegram:${key}`, data })
  }
  return result
}

export function incoming(message: TelegramMessage, self: TelegramSelf): Message | undefined {
  const result = segments(message, self)
  if (!result?.length) return undefined
  const source = message.reply_to_message
  const topic = threadOf(message)
  if (
    source &&
    source.chat.id === message.chat.id &&
    (threadOf(source)?.id === topic?.id ||
      messageKey(source.chat.id, source.message_id) === topic?.rootMessageId)
  ) {
    result.unshift({
      type: 'reply',
      data: { id: messageKey(source.chat.id, source.message_id), message: segments(source, self, true) },
    })
  }
  return result
}
