import { z } from 'zod'
import type { MessageTarget } from '../../core/bot.ts'
import { UnsupportedError } from '../../core/errors.ts'
import { isSegment, type Message, type Segment } from '../../core/message/index.ts'
import type { MediaSegment } from '../../core/message/media.ts'
import { openid, platform } from './config.ts'
import type { QQMedia } from './media.ts'
import { destination, type References } from './message.ts'

const https = z.url({ protocol: /^https$/ }).max(1024)
const card = z.object({
  title: z.string().min(1).max(50),
  description: z.string().min(1).max(200),
  url: https,
  pic_url: https,
})
export const receipt = z.object({
  id: z.string().min(1),
  ext_info: z.object({ ref_idx: z.string().optional() }).optional(),
})
export type Receipt = z.output<typeof receipt>
export type Anchor =
  | { target: MessageTarget; msg_id: string; event_id?: never }
  | { target: MessageTarget; event_id: string; msg_id?: never }
export function anchorFields(anchor: Anchor | undefined, seq: number) {
  if (!anchor) return {}
  return { msg_seq: seq, ...(anchor.msg_id ? { msg_id: anchor.msg_id } : { event_id: anchor.event_id }) }
}

export function keyboard(buttons: Record<string, unknown>[]) {
  if (buttons.length > 25) throw new RangeError('QQ 键盘最多 25 个按钮')
  const rows = []
  const columns = Math.max(3, Math.ceil(buttons.length / 5))
  for (let i = 0; i < buttons.length; i += columns) rows.push({ buttons: buttons.slice(i, i + columns) })
  return { content: { rows } }
}
export function button(id: string, label: string, type: number, data: string) {
  if ([...label].length > 10) throw new RangeError('QQ 按钮文字最多 10 个字符')
  return {
    id,
    render_data: { label, visited_label: label, style: 1 },
    action: { type, permission: { type: 2 }, data, ...(type === 2 && { enter: true }) },
  }
}

interface Part {
  message: Message
  body: Record<string, unknown>
  media?: MediaSegment
  wakeup?: boolean
}
const textMarkers = { bold: '**', italic: '*', strike: '~~' }
function render(segments: Message, guild: boolean) {
  let text = ''
  const markdown = segments.some(
    (item) =>
      isSegment(item, 'markdown') ||
      (!guild && isSegment(item, 'at') && item.data.id !== 'all') ||
      (isSegment(item, 'text') && !!item.data.style?.length),
  )
  const buttons = []
  const literal = (value: string) => value.replace(/([\\*_~|<>`[\]])/g, '\\$1')
  for (const item of segments) {
    if (isSegment(item, 'text')) {
      let value = markdown ? literal(item.data.text) : item.data.text
      for (const style of item.data.style ?? []) {
        if (style === 'bold' || style === 'italic' || style === 'strike') {
          const marker = textMarkers[style]
          value = marker + value + marker
        }
      }
      text += guild ? value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') : value
    } else if (isSegment(item, 'markdown')) {
      text += item.data.content
    } else if (isSegment(item, 'at')) {
      if (item.data.id === 'all') text += '<qqbot-at-everyone />'
      else {
        text += `<qqbot-at-user id="${openid.parse(item.data.id)}" />`
      }
    } else if (isSegment(item, 'face')) {
      text += guild ? `<emoji:${openid.parse(item.data.id)}>` : `[表情 ${item.data.id}]`
    } else if (isSegment(item, 'button')) {
      const { label, kind, value } = item.data
      if (guild || [...label].length > 10 || buttons.length >= 25) text += `\n${label}：${value}`
      else buttons.push(button(String(buttons.length), label, kind === 'link' ? 0 : 2, value))
    } else throw new UnsupportedError(platform, item.type)
  }
  if (!text) text = buttons.map((item) => item.render_data.label).join(' / ')
  const value = markdown ? { markdown: { content: text } } : { content: text }
  return {
    ...(!guild && { msg_type: markdown ? 2 : 0 }),
    ...value,
    ...(buttons.length && { keyboard: keyboard(buttons) }),
  }
}
function special(item: Segment, guild: boolean): Part {
  const message = [item]
  if (
    isSegment(item, 'image') ||
    isSegment(item, 'file') ||
    isSegment(item, 'audio') ||
    isSegment(item, 'video')
  ) {
    if (guild && item.type !== 'image') throw new UnsupportedError(platform, item.type)
    return { message, media: item, body: {} }
  }
  if (guild) {
    if (item.type === 'qq_claw:embed') return { message, body: { embed: item.data } }
    if (item.type === 'qq_claw:ark') return { message, body: { ark: item.data } }
  } else {
    if (item.type === 'qq_claw:card')
      return { message, body: { msg_type: 8, card: { type: 'tuwen', content: card.parse(item.data) } } }
    if (item.type === 'qq_claw:wakeup')
      return {
        message,
        wakeup: true,
        body: { msg_type: 0, content: z.string().min(1).parse(item.data.text), is_wakeup: true },
      }
    if (item.type === 'qq_claw:keyboard') {
      const { text, keyboard } = z
        .object({ text: z.string().min(1), keyboard: z.record(z.string(), z.unknown()) })
        .parse(item.data)
      return { message, body: { msg_type: 0, content: text, keyboard } }
    }
  }
  throw new UnsupportedError(platform, item.type)
}

export function outgoing(message: Message, target: MessageTarget, refs: References) {
  const { guild } = destination(target)
  const parts: Part[] = []
  let text: Message = []
  const flush = () => {
    if (!text.length) return
    parts.push({ message: text, body: render(text, guild) })
    text = []
  }
  const first = message[0]
  const reply = first && isSegment(first, 'reply') ? first : undefined
  for (const item of message.slice(reply ? 1 : 0)) {
    if (['text', 'markdown', 'at', 'face', 'button'].includes(item.type)) text.push(item)
    else {
      flush()
      parts.push(special(item, guild))
    }
  }
  flush()
  if (parts.some((item) => item.wakeup) && (guild || target.type !== 'private' || reply || parts.length > 1))
    throw new UnsupportedError(platform, 'wakeup')
  if (reply && parts[0]) {
    const ref = refs.quote(target, reply.data.id)
    if (ref) {
      parts[0].body.message_reference = { message_id: ref }
      parts[0].message.unshift(reply)
    }
  }
  return parts
}

export async function payload(
  part: Part,
  target: MessageTarget,
  media: QQMedia,
  anchor: Anchor | undefined,
  seq: number,
  signal?: AbortSignal,
) {
  const { guild } = destination(target)
  const fields = part.wakeup ? {} : anchorFields(anchor, seq)
  const body: Record<string, unknown> = { ...part.body, ...fields }
  if (guild) delete body.msg_seq
  if (!part.media) return body
  if (!guild) {
    const file_info = await media.upload(target, part.media, signal)
    return { ...body, msg_type: 7, media: { file_info } }
  }
  const { bytes, name } = await media.source(part.media, signal)
  const form = new FormData()
  for (const [key, value] of Object.entries(body))
    form.set(key, typeof value === 'string' ? value : JSON.stringify(value))
  form.set('file_image', new Blob([new Uint8Array(bytes)]), name)
  return form
}
