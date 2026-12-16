import { z } from 'zod'
import type { MessageTarget } from '../../core/bot.ts'
import { isSegment, type Message, type Segment, seg } from '../../core/message/index.ts'
import type { MediaSegment } from '../../core/message/media.ts'
import { base64Media, localMedia, mediaName, remoteMedia } from '../media-source.ts'
import { messageKey, parseMessageKey } from './incoming.ts'

export const sentMessage = z.object({ message_id: z.int().nonnegative() })
export const keyboardSchema = z.object({
  text: z.string().min(1).max(4096),
  reply_markup: z.object({
    inline_keyboard: z.array(
      z
        .array(
          z.object({
            text: z.string().min(1),
            callback_data: z
              .string()
              .min(1)
              .refine((value) => Buffer.byteLength(value) <= 64),
          }),
        )
        .max(8),
    ),
  }),
})
const threadId = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.int().positive())

export function destination(target: MessageTarget) {
  const chat_id = target.id
  if (!target.thread) return { chat_id }
  if (target.thread.id.startsWith('dm:')) {
    const direct_messages_topic_id = threadId.parse(target.thread.id.slice(3))
    if (target.thread.rootMessageId !== `${chat_id}:dm:${direct_messages_topic_id}`)
      throw new TypeError('无效的 Telegram 频道私信话题')
    return { chat_id, direct_messages_topic_id }
  }
  const message_thread_id = threadId.parse(target.thread.id)
  if (target.thread.rootMessageId !== messageKey(chat_id, message_thread_id))
    throw new TypeError('无效的 Telegram 话题根消息')
  return { chat_id, message_thread_id }
}

interface TextEntity {
  type: string
  offset: number
  length: number
  url?: string
}
interface Part {
  message: Message
  text: string
  entities: TextEntity[]
  media?: MediaSegment
  reply_markup?: z.output<typeof keyboardSchema>['reply_markup']
}

function appendText(part: Part, segment: Segment): void {
  const offset = part.text.length
  if (isSegment(segment, 'text')) {
    const { text, style } = segment.data
    part.text += text
    const styles = style?.includes('code') ? ['code'] : style
    for (const kind of styles ?? []) {
      if (text)
        part.entities.push({ type: kind === 'strike' ? 'strikethrough' : kind, offset, length: text.length })
    }
  } else if (isSegment(segment, 'at')) {
    const { id } = segment.data
    const label = `@${id}`
    part.text += `${label} `
    if (/^\d+$/.test(id))
      part.entities.push({ type: 'text_link', offset, length: label.length, url: `tg://user?id=${id}` })
  }
}

function* splitText(message: Message): Generator<Part> {
  let part: Part = { message: [], text: '', entities: [] }
  for (const item of message) {
    if (isSegment(item, 'at')) {
      if (part.text.length + item.data.id.length + 2 > 4096) {
        if (part.text) yield part
        part = { message: [], text: '', entities: [] }
      }
      part.message.push(item)
      appendText(part, item)
    } else if (isSegment(item, 'text')) {
      let rest = item.data.text
      while (rest) {
        let length = Math.min(4096 - part.text.length, rest.length)
        if (length < rest.length && /[\uD800-\uDBFF]/.test(rest.charAt(length - 1))) length--
        if (length > 0) {
          const slice = seg.text(rest.slice(0, length), item.data.style)
          appendText(part, slice)
          part.message.push(slice)
          rest = rest.slice(length)
        }
        if (rest) {
          yield part
          part = { message: [], text: '', entities: [] }
        }
      }
    }
  }
  if (part.text) yield part
}

export function* outgoing(message: Message, target: MessageTarget) {
  const address = destination(target)
  const reply = message.find((item) => isSegment(item, 'reply'))
  let quote: number | undefined
  if (reply) {
    const reference = parseMessageKey(reply.data.id)
    if (reference.chat_id !== target.id) throw new TypeError('Telegram 引用必须属于当前聊天')
    quote = reference.message_id
  }
  const parts = function* (): Generator<Part> {
    let text: Message = []
    for (const item of message) {
      if (isSegment(item, 'reply')) continue
      if (isSegment(item, 'text') || isSegment(item, 'at')) {
        text.push(item)
        continue
      }
      yield* splitText(text)
      text = []
      if (item.type === 'telegram:keyboard') {
        yield { message: [item], entities: [], ...keyboardSchema.parse(item.data) }
        continue
      }
      if (
        !isSegment(item, 'image') &&
        !isSegment(item, 'audio') &&
        !isSegment(item, 'video') &&
        !isSegment(item, 'file')
      )
        throw new TypeError('未知 Telegram 消息段')
      yield { message: [item], media: item, text: '', entities: [] }
    }
    yield* splitText(text)
  }
  for (const part of parts()) {
    if (quote !== undefined && reply) part.message.unshift(reply)
    const params = {
      ...address,
      ...(quote !== undefined && { reply_parameters: { message_id: quote } }),
      ...(part.reply_markup && { reply_markup: part.reply_markup }),
    }
    yield { ...part, params }
    quote = undefined
  }
}

const mediaMethods = {
  photo: ['sendPhoto', 'image.jpg'],
  audio: ['sendAudio', 'audio.mp3'],
  voice: ['sendVoice', 'voice.ogg'],
  video: ['sendVideo', 'video.mp4'],
  video_note: ['sendVideoNote', 'video.mp4'],
  document: ['sendDocument', 'file.bin'],
  sticker: ['sendSticker', 'sticker.webp'],
  animation: ['sendAnimation', 'animation.gif'],
} as const
const defaultKind = { image: 'photo', audio: 'audio', video: 'video', file: 'document' } as const

export async function mediaRequest(
  segment: MediaSegment,
  params: Record<string, unknown>,
  signal: AbortSignal,
) {
  const source = segment.data.file
  if ('telegramKind' in segment.data && segment.data.telegramKind === 'live_photo') {
    const fileId = z.string().regex(/^[\w-]+$/)
    const { file, telegramPhoto } = z.object({ file: fileId, telegramPhoto: fileId }).parse(segment.data)
    return {
      method: 'sendLivePhoto',
      body: { ...params, live_photo: file, photo: telegramPhoto },
    }
  }
  const kind =
    'telegramKind' in segment.data
      ? z
          .enum(['photo', 'audio', 'voice', 'video', 'video_note', 'document', 'sticker', 'animation'])
          .parse(segment.data.telegramKind)
      : defaultKind[segment.type]
  const [method, fallback] = mediaMethods[kind]
  if (/^[\w-]+$/.test(source)) return { method, body: { ...params, [kind]: source } }
  const limit = (kind === 'photo' ? 10 : 50) * 1024 * 1024
  const url = source.startsWith('base64://') ? undefined : new URL(source)
  const data = url
    ? url.protocol === 'file:'
      ? await localMedia(url, signal, limit)
      : await remoteMedia(url, signal, limit)
    : base64Media(source.slice(9), limit)
  if (!data.length || data.length > limit) throw new RangeError('无效的 Telegram 媒体大小')
  const body = new FormData()
  for (const [key, value] of Object.entries(params))
    body.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value))
  const name =
    mediaName(segment.type === 'file' ? segment.data.name : undefined) ?? mediaName(url?.pathname) ?? fallback
  body.set(kind, new Blob([new Uint8Array(data)]), name)
  return { method, body }
}
