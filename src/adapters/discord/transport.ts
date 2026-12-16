import type { BaseMessageOptions } from 'discord.js'
import type { GroupInfo, GroupMemberInfo, MessageTarget, UserInfo } from '../../core/bot.ts'
import type { DiscordOperation } from './actions.ts'
import type { DiscordNotice } from './events.ts'

export interface DiscordAttachment {
  name: string
  size: number
  contentType?: string
  url: string
}

export interface DiscordChannel {
  channelId: string
  guildId?: string
  parentId?: string
}

export interface DiscordMessage extends DiscordChannel {
  id: string
  author: UserInfo
  authorBot?: boolean
  role?: 'owner' | 'admin' | 'member'
  time: number
  text: string
  attachments: DiscordAttachment[]
  replyId?: string
}

export interface DiscordDelivery
  extends Pick<BaseMessageOptions, 'content' | 'components' | 'files' | 'allowedMentions'> {
  replyId?: string
}

export interface DiscordCommand extends DiscordMessage {
  defer(): Promise<void>
  respond(payload: DiscordDelivery): Promise<string>
}

export interface DiscordAction extends DiscordChannel {
  eventId: string
  userId: string
  messageId: string
  customId: string
  values?: string[]
  defer(): Promise<void>
  expired(): Promise<void>
}

export interface DiscordHandlers {
  ready(self: UserInfo): void
  reconnecting(): void
  failed(reason: 'auth' | 'intent' | 'gateway' | 'registration' | 'network'): void
  message(message: DiscordMessage): void
  notice(notice: DiscordNotice): void
  invalidNotice(platformType: string): void
  command(command: DiscordCommand): Promise<void>
  component(action: DiscordAction): Promise<void>
  interactionError(eventId: string): void
}

export interface DiscordTransport {
  readonly interactionDelivery?: 'gateway' | 'http' | 'unknown'
  start(handlers: DiscordHandlers): Promise<void>
  close(): Promise<void>
  send(target: MessageTarget, payload: DiscordDelivery): Promise<string>
  edit(messageId: string, payload: DiscordDelivery): Promise<void>
  delete(messageId: string): Promise<void>
  get(messageId: string): Promise<DiscordMessage>
  groups(): Promise<GroupInfo[]>
  member(groupId: string, userId: string): Promise<GroupMemberInfo>
  members(groupId: string): Promise<GroupMemberInfo[]>
  execute(operation: DiscordOperation): Promise<unknown>
}

export function messageKey(channelId: string, messageId: string): string {
  return `${channelId}:${messageId}`
}

export function messageAddress(key: string) {
  const parts = /^(\d{1,20}):(\d{1,20})$/.exec(key)
  if (!parts?.[1] || !parts[2]) throw new Error('Discord 消息 ID 必须为 频道ID:消息ID')
  return { channelId: parts[1], id: parts[2] }
}

export function discordTarget(channel: DiscordChannel, userId: string): MessageTarget {
  if (!channel.guildId) return { type: 'private', id: userId }
  if (!channel.parentId) return { type: 'group', id: channel.channelId }
  return {
    type: 'group',
    id: channel.parentId,
    thread: { id: channel.channelId, rootMessageId: channel.channelId },
  }
}

/** Only carry numeric protocol details across the SDK boundary. */
export class DiscordError extends Error {
  readonly status?: number
  readonly code?: number

  constructor(status?: number, code?: number) {
    super(`Discord API 请求失败（HTTP ${status ?? '未知'}，错误码 ${code ?? '未知'}）`)
    this.status = status
    this.code = code
  }
}

export async function request<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof DiscordError) throw error
    if (typeof error !== 'object' || error === null) throw new DiscordError()
    const status = 'status' in error && typeof error.status === 'number' ? error.status : undefined
    const code = 'code' in error && typeof error.code === 'number' ? error.code : undefined
    throw new DiscordError(status, code)
  }
}
