import { z } from 'zod'
import type { MessageThread } from '../../core/bot.ts'
import { type Message, seg } from '../../core/message/index.ts'

export const userSchema = z.object({
  id: z.int().positive(),
  is_bot: z.boolean(),
  first_name: z.string(),
  last_name: z.string().optional(),
  username: z.string().optional(),
})
export const selfSchema = userSchema.extend({ is_bot: z.literal(true), username: z.string().min(1) })
export type TelegramSelf = z.output<typeof selfSchema>

const attachment = z.object({
  file_id: z.string().regex(/^[\w-]+$/),
  file_name: z.string().optional(),
  file_size: z.int().nonnegative().optional(),
  mime_type: z.string().optional(),
})
const entities = z.array(
  z.object({
    type: z.string(),
    offset: z.int().nonnegative(),
    length: z.int().positive(),
    user: userSchema.optional(),
  }),
)
const content = z.object({
  message_id: z.int().nonnegative(),
  date: z.int().nonnegative(),
  chat: z.object({ id: z.int(), type: z.string(), title: z.string().optional() }),
  from: userSchema.optional(),
  sender_chat: z.object({ id: z.int(), title: z.string().optional() }).optional(),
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
})
export const messageSchema = content.extend({ reply_to_message: content.optional() })
export type TelegramMessage = z.output<typeof messageSchema>
export const callbackSchema = z.object({
  id: z.string().min(1),
  from: userSchema,
  message: content.optional(),
  data: z.string().optional(),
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
    ['image', message.photo?.at(-1), 'photo'],
    ['audio', message.voice, 'voice'],
    ['audio', message.audio, 'audio'],
    ['video', message.video, 'video'],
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
        ...(item.file_size !== undefined && { size: item.file_size }),
        ...(item.file_name && { name: item.file_name }),
        ...(item.mime_type && { mime_type: item.mime_type }),
        ...(kind === 'photo' && { mime_type: 'image/jpeg' }),
      },
    })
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
