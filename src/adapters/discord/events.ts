import { z } from 'zod'
import type { MessageThread } from '../../core/bot.ts'
import type { AnyEvent, PlatformNoticeEvent } from '../../core/event/index.ts'
import { messageKey } from './transport.ts'

const id = z.string().regex(/^\d{1,20}$/)
const user = z.object({ id })
const channel = z.object({ channel_id: id, guild_id: id.optional() })
const message = channel.extend({ id, author: user.optional() })
const emoji = z.object({ name: z.string().nullable(), id: id.nullable(), animated: z.boolean().optional() })
const reaction = channel.extend({ message_id: id, emoji, user_id: id, burst: z.boolean().optional() })
const vote = channel.extend({ message_id: id, user_id: id, answer_id: z.number().int() })
const member = z.object({ guild_id: id, user })
const profile = member.extend({
  nick: z.string().nullable().optional(),
  roles: z.array(id),
  communication_disabled_until: z.string().nullable().optional(),
})
const guild = z.object({ id, name: z.string().optional(), unavailable: z.boolean().optional() })
const role = z.object({ guild_id: id, role: z.object({ id, name: z.string(), permissions: z.string() }) })
const room = z.object({
  guild_id: id,
  id,
  name: z.string().nullable().optional(),
  type: z.number().int(),
  parent_id: id.nullable().optional(),
  thread_metadata: z.object({ archived: z.boolean(), locked: z.boolean().optional() }).optional(),
})

// Keep only fields intended for plugins. Gateway payloads may contain signed URLs and nested credentials.
const notices = {
  MESSAGE_UPDATE: [
    'message.updated',
    message.extend({
      content: z.string().optional(),
      pinned: z.boolean().optional(),
      edited_timestamp: z.string().nullable().optional(),
    }),
  ],
  MESSAGE_DELETE: ['message.deleted', message],
  MESSAGE_DELETE_BULK: ['message.bulkDeleted', channel.extend({ ids: z.array(id).min(1) })],
  MESSAGE_REACTION_ADD: ['reaction.added', reaction],
  MESSAGE_REACTION_REMOVE: ['reaction.removed', reaction],
  MESSAGE_REACTION_REMOVE_ALL: ['reaction.cleared', channel.extend({ message_id: id })],
  MESSAGE_REACTION_REMOVE_EMOJI: ['reaction.emojiCleared', channel.extend({ message_id: id, emoji })],
  MESSAGE_POLL_VOTE_ADD: ['poll.voteAdded', vote],
  MESSAGE_POLL_VOTE_REMOVE: ['poll.voteRemoved', vote],
  GUILD_MEMBER_ADD: ['member.joined', profile],
  GUILD_MEMBER_UPDATE: ['member.updated', profile],
  GUILD_MEMBER_REMOVE: ['member.left', member],
  GUILD_BAN_ADD: ['member.banned', member],
  GUILD_BAN_REMOVE: ['member.unbanned', member],
  GUILD_CREATE: ['guild.available', guild],
  GUILD_UPDATE: ['guild.updated', guild],
  GUILD_DELETE: ['guild.removed', guild],
  GUILD_ROLE_CREATE: ['role.created', role],
  GUILD_ROLE_UPDATE: ['role.updated', role],
  GUILD_ROLE_DELETE: ['role.deleted', z.object({ guild_id: id, role_id: id })],
  CHANNEL_CREATE: ['channel.created', room],
  CHANNEL_UPDATE: ['channel.updated', room],
  CHANNEL_DELETE: ['channel.deleted', room],
  CHANNEL_PINS_UPDATE: [
    'channel.pinsUpdated',
    channel.extend({ last_pin_timestamp: z.string().nullable().optional() }),
  ],
  THREAD_CREATE: ['thread.created', room],
  THREAD_UPDATE: ['thread.updated', room],
  THREAD_DELETE: ['thread.deleted', room],
  THREAD_MEMBERS_UPDATE: [
    'thread.membersUpdated',
    z.object({
      guild_id: id,
      id,
      added_members: z.array(z.object({ user_id: id })).optional(),
      removed_member_ids: z.array(id).optional(),
    }),
  ],
  USER_UPDATE: [
    'self.updated',
    z.object({ id, username: z.string(), global_name: z.string().nullable().optional() }),
  ],
} as const

type EventType = keyof typeof notices
type NoticeName = (typeof notices)[EventType][0] | 'guild.unavailable'

export interface DiscordNotice {
  name: `notice.discord.${NoticeName}`
  platformType: EventType
  guildId?: string
  channelId?: string
  groupId?: string
  thread?: MessageThread
  userId?: string
  messageId?: string
  messageIds?: string[]
  roleId?: string
  raw: z.output<(typeof notices)[EventType][1]>
}

export type DiscordNoticeEvent = PlatformNoticeEvent &
  {
    [K in EventType]: DiscordNotice & { platformType: K; raw: z.output<(typeof notices)[K][1]> }
  }[EventType]

export function isDiscordNotice(event: AnyEvent): event is DiscordNoticeEvent {
  return (
    event.platform === 'discord' &&
    event.kind === 'notice' &&
    event.name.startsWith('notice.discord.') &&
    'platformType' in event &&
    Object.hasOwn(notices, event.platformType)
  )
}

function isSupported(type: string): type is EventType {
  return Object.hasOwn(notices, type)
}

export function parseNotice(
  type: string,
  payload: unknown,
  threadParent: (channelId: string) => string | undefined,
): DiscordNotice | undefined {
  if (!isSupported(type)) return
  const [name, schema] = notices[type]
  const raw = schema.parse(payload)
  const notice: DiscordNotice = { name: `notice.discord.${name}`, platformType: type, raw }
  if ('guild_id' in raw) notice.guildId = raw.guild_id
  if ('user_id' in raw && typeof raw.user_id === 'string') notice.userId = raw.user_id
  if ('user' in raw) notice.userId = raw.user.id
  if ('role' in raw) notice.roleId = raw.role.id
  if ('role_id' in raw) notice.roleId = raw.role_id
  if ('username' in raw) notice.userId = raw.id
  if ('id' in raw && !('channel_id' in raw) && !('guild_id' in raw) && !('username' in raw)) {
    notice.guildId = raw.id
    if (type === 'GUILD_DELETE' && raw.unavailable) notice.name = 'notice.discord.guild.unavailable'
  }
  if ('channel_id' in raw) {
    notice.channelId = raw.channel_id
    if ('id' in raw) {
      notice.userId = raw.author?.id
      notice.messageId = messageKey(raw.channel_id, raw.id)
    }
    if ('message_id' in raw) notice.messageId = messageKey(raw.channel_id, raw.message_id)
    if ('ids' in raw) notice.messageIds = raw.ids.map((id) => messageKey(raw.channel_id, id))
  } else if ('id' in raw && 'guild_id' in raw) notice.channelId = raw.id
  if (notice.guildId && notice.channelId) {
    const parent =
      type.startsWith('THREAD_') && 'parent_id' in raw ? raw.parent_id : threadParent(notice.channelId)
    notice.groupId = parent ?? notice.channelId
    if (parent) notice.thread = { id: notice.channelId, rootMessageId: notice.channelId }
  }
  return notice
}
