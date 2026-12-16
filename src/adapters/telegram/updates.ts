import { z } from 'zod'
import type { MessageThread } from '../../core/bot.ts'
import type { AnyEvent, PlatformNoticeEvent } from '../../core/event/index.ts'
import type { TelegramBot } from './bot.ts'
import { callbackSchema, chatSchema, messageSchema, pollSchema, userSchema } from './incoming.ts'

const id = z.string().min(1)
const timestamp = z.int().nonnegative()
const messageId = z.int().nonnegative()
const member = z.looseObject({
  user: userSchema,
  status: z.enum(['creator', 'administrator', 'member', 'restricted', 'left', 'kicked']),
  is_member: z.boolean().optional(),
  can_send_messages: z.boolean().optional(),
  until_date: timestamp.optional(),
  tag: z.string().optional(),
  custom_title: z.string().optional(),
})
const membership = z.looseObject({
  chat: chatSchema,
  from: userSchema,
  date: timestamp,
  old_chat_member: member,
  new_chat_member: member,
  via_join_request: z.boolean().optional(),
  invite_link: z.looseObject({}).optional(),
})
const reaction = z.discriminatedUnion('type', [
  z.looseObject({ type: z.literal('emoji'), emoji: id }),
  z.looseObject({ type: z.literal('custom_emoji'), custom_emoji_id: id }),
  z.looseObject({ type: z.literal('paid') }),
])
const query = z.looseObject({ id, from: userSchema })
const widget = query.extend({ data: z.string(), widget_id: id.optional() })
const boostSource = z.looseObject({ source: id, user: userSchema.optional() })

// Bot API 10.5 Update. Derive the polling filter and the discriminated plugin type from this table.
const payloads = {
  message: messageSchema,
  edited_message: messageSchema,
  channel_post: messageSchema,
  edited_channel_post: messageSchema,
  business_connection: z.looseObject({
    id,
    user: userSchema,
    date: timestamp,
    is_enabled: z.boolean(),
    user_chat_id: z.int(),
  }),
  business_message: messageSchema,
  edited_business_message: messageSchema,
  deleted_business_messages: z.looseObject({
    business_connection_id: id,
    chat: chatSchema,
    message_ids: z.array(messageId),
  }),
  guest_message: messageSchema,
  message_reaction: z.looseObject({
    chat: chatSchema,
    message_id: messageId,
    date: timestamp,
    user: userSchema.optional(),
    actor_chat: chatSchema.optional(),
    old_reaction: z.array(reaction),
    new_reaction: z.array(reaction),
  }),
  message_reaction_count: z.looseObject({
    chat: chatSchema,
    message_id: messageId,
    date: timestamp,
    reactions: z.array(z.looseObject({ type: reaction, total_count: z.int().nonnegative() })),
  }),
  inline_query: query.extend({ query: z.string(), offset: z.string() }),
  chosen_inline_result: z.looseObject({
    result_id: id,
    from: userSchema,
    query: z.string(),
    inline_message_id: id.optional(),
  }),
  callback_query: callbackSchema,
  widget_query: widget.extend({
    chat: chatSchema.optional(),
    message_id: messageId.optional(),
    inline_message_id: id.optional(),
  }),
  shared_widget_query: widget,
  shipping_query: query.extend({ invoice_payload: z.string(), shipping_address: z.looseObject({}) }),
  pre_checkout_query: query.extend({ invoice_payload: z.string(), currency: id, total_amount: z.int() }),
  purchased_paid_media: z.looseObject({ from: userSchema, paid_media_payload: z.string() }),
  poll: pollSchema,
  poll_answer: z.looseObject({
    poll_id: id,
    user: userSchema.optional(),
    voter_chat: chatSchema.optional(),
    option_ids: z.array(z.int().nonnegative()),
    option_persistent_ids: z.array(id).optional(),
  }),
  my_chat_member: membership,
  chat_member: membership,
  chat_join_request: z.looseObject({
    chat: chatSchema,
    from: userSchema,
    date: timestamp,
    bio: z.string().optional(),
    user_chat_id: z.int().optional(),
    query_id: id.optional(),
  }),
  chat_boost: z.looseObject({
    chat: chatSchema,
    boost: z.looseObject({
      boost_id: id,
      add_date: timestamp,
      expiration_date: timestamp,
      source: boostSource,
    }),
  }),
  removed_chat_boost: z.looseObject({
    chat: chatSchema,
    boost_id: id,
    remove_date: timestamp,
    source: boostSource,
  }),
  managed_bot: z.looseObject({ user: userSchema, bot: userSchema }),
  subscription: z.looseObject({ user: userSchema, invoice_payload: z.string(), state: z.string() }),
  stopped_message_generation: z.looseObject({
    chat: chatSchema,
    message_thread_id: z.int().optional(),
    draft_id: z.int(),
  }),
}

const update = z.object(payloads)
export const updateType = update.keyof()
export const telegramUpdateTypes = Object.freeze(updateType.options)
export type TelegramUpdateType = keyof typeof payloads
export const telegramUpdate = update.partial()
export type TelegramUpdate = z.output<typeof telegramUpdate>

export type TelegramNotice = {
  [K in TelegramUpdateType]: PlatformNoticeEvent & {
    readonly platform: 'telegram'
    readonly name: `notice.telegram.${K}`
    readonly platformType: K
    readonly updateId: string
    readonly bot: TelegramBot
    readonly raw: z.output<(typeof payloads)[K]>
    readonly messageId?: string
    readonly thread?: MessageThread
  }
}[TelegramUpdateType]

export function isTelegramNotice(event: AnyEvent): event is TelegramNotice {
  return (
    event.platform === 'telegram' &&
    event.kind === 'notice' &&
    event.name.startsWith('notice.telegram.') &&
    'updateId' in event
  )
}
