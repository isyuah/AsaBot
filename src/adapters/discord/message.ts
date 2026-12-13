import { isSegment, type Message, seg, type TextStyle } from '../../core/message/index.ts'
import type { DiscordMedia } from './media.ts'
import { type DiscordDelivery, type DiscordMessage, discordTarget, messageKey } from './transport.ts'

export function incoming(source: DiscordMessage, media: DiscordMedia) {
  const message: Message = []
  if (source.replyId) message.push(seg.reply(messageKey(source.channelId, source.replyId)))
  let offset = 0
  for (const mention of source.text.matchAll(/<@!?(\d{1,20})>/g)) {
    if (mention.index > offset) message.push(seg.text(source.text.slice(offset, mention.index)))
    if (mention[1]) message.push(seg.at(mention[1]))
    offset = mention.index + mention[0].length
  }
  if (offset < source.text.length) message.push(seg.text(source.text.slice(offset)))
  for (const attachment of source.attachments) message.push(media.remember(attachment))
  const target = discordTarget(source, source.author.userId)
  return {
    message,
    messageId: messageKey(source.channelId, source.id),
    conversationId: source.channelId,
    time: source.time,
    userId: source.author.userId,
    sender: { ...source.author, role: source.role },
    ...(target.type === 'private'
      ? { messageType: 'private' as const }
      : { messageType: 'group' as const, groupId: target.id, thread: target.thread }),
  }
}

const markers: Record<TextStyle, string> = {
  bold: '**',
  italic: '*',
  underline: '__',
  strike: '~~',
  code: '`',
  spoiler: '||',
}

export function* chunks(text: string) {
  for (let offset = 0; offset < text.length; ) {
    let end = Math.min(offset + 2000, text.length)
    const last = text.charCodeAt(end - 1)
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--
    yield text.slice(offset, end)
    offset = end
  }
}

export async function* outgoing(message: Message, media: DiscordMedia) {
  let text = ''
  let replyId: string | undefined
  const users = new Set<string>()
  let files: Awaited<ReturnType<DiscordMedia['upload']>>[] = []
  const parts = function* () {
    const captions = chunks(text)
    let content = captions.next().value
    if (!content && !files.length) return
    do {
      const payload: DiscordDelivery = {
        content: content || undefined,
        allowedMentions: {
          parse: [],
          users: [...users].filter((id) => content?.includes(`<@${id}>`)).slice(0, 100),
          repliedUser: false,
        },
        ...(files.length && { files }),
        ...(replyId && { replyId }),
      }
      yield payload
      files = []
      replyId = undefined
      content = captions.next().value
    } while (content)
    users.clear()
    text = ''
  }
  for (const part of message) {
    if (isSegment(part, 'text')) {
      let value = part.data.text
      for (const style of part.data.style ?? []) value = `${markers[style]}${value}${markers[style]}`
      text += value
    } else if (isSegment(part, 'markdown')) text += part.data.content
    else if (isSegment(part, 'at')) {
      if (/^\d{1,20}$/.test(part.data.id)) {
        users.add(part.data.id)
        text += `<@${part.data.id}>`
      } else text += `@${part.data.id}`
    } else if (isSegment(part, 'reply')) {
      if (!part.data.id.startsWith('interaction:')) replyId = part.data.id
    } else if (
      isSegment(part, 'image') ||
      isSegment(part, 'file') ||
      isSegment(part, 'video') ||
      isSegment(part, 'audio')
    ) {
      if (files.length === 10) yield* parts()
      files.push(await media.upload(part))
    }
  }
  yield* parts()
}
