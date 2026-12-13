import {
  ApplicationCommandOptionType,
  type Attachment,
  Client,
  Events,
  type GatewayDispatchPayload,
  GatewayIntentBits,
  type GuildMember,
  type Interaction,
  type InteractionWebhook,
  type Message,
  MessageFlags,
  Partials,
  PermissionFlagsBits,
  Routes,
  type User,
} from 'discord.js'
import { z } from 'zod'
import type { GroupInfo, GroupMemberInfo, MessageTarget } from '../../core/bot.ts'
import type { DiscordOperation } from './actions.ts'
import type { DiscordConfig } from './config.ts'
import { type DiscordNotice, parseNotice } from './events.ts'
import {
  type DiscordDelivery,
  DiscordError,
  type DiscordHandlers,
  type DiscordMessage,
  type DiscordTransport,
  messageAddress,
  messageKey,
} from './transport.ts'

function userInfo(user: User) {
  return { userId: user.id, nickname: user.displayName, avatar: user.displayAvatarURL() }
}

function memberInfo(groupId: string, member: GuildMember): GroupMemberInfo {
  return {
    ...userInfo(member.user),
    groupId,
    guildId: member.guild.id,
    avatar: member.displayAvatarURL(),
    card: member.nickname ?? undefined,
    role:
      member.id === member.guild.ownerId
        ? 'owner'
        : member.permissions.has(PermissionFlagsBits.Administrator)
          ? 'admin'
          : 'member',
    roleIds: [...member.roles.cache.keys()].filter((id) => id !== member.guild.id),
    timeoutUntil: member.communicationDisabledUntilTimestamp ?? undefined,
  }
}

function attachmentInfo(attachment: Attachment) {
  return {
    name: attachment.name,
    url: attachment.url,
    size: attachment.size,
    contentType: attachment.contentType ?? undefined,
  }
}

function messageInfo(message: Message): DiscordMessage {
  return {
    id: message.id,
    guildId: message.guildId ?? undefined,
    channelId: message.channelId,
    parentId: message.channel.isThread() ? (message.channel.parentId ?? undefined) : undefined,
    author: { ...userInfo(message.author), card: message.member?.displayName },
    authorBot: message.author.bot,
    role:
      message.author.id === message.guild?.ownerId
        ? 'owner'
        : message.member?.permissions.has(PermissionFlagsBits.Administrator)
          ? 'admin'
          : 'member',
    time: message.createdTimestamp,
    text: message.content,
    attachments: message.attachments.map(attachmentInfo),
    replyId: message.reference?.channelId === message.channelId ? message.reference.messageId : undefined,
  }
}

export class DiscordGateway implements DiscordTransport {
  interactionDelivery: 'gateway' | 'http' | 'unknown' = 'unknown'
  readonly #config: DiscordConfig
  readonly #client: Client
  readonly #originals = new Map<string, { webhook: InteractionWebhook; expiresAt: number }>()
  #closed = false

  constructor(config: DiscordConfig) {
    this.#config = config
    this.#client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.DirectMessageReactions,
        GatewayIntentBits.GuildMessagePolls,
        GatewayIntentBits.DirectMessagePolls,
        GatewayIntentBits.GuildModeration,
        ...(config.guildMembers ? [GatewayIntentBits.GuildMembers] : []),
        ...(config.messageContent ? [GatewayIntentBits.MessageContent] : []),
      ],
      partials: [Partials.Channel],
      allowedMentions: { parse: [], repliedUser: false },
      rest: { retries: 0, timeout: 15_000 },
    })
  }

  async start(handlers: DiscordHandlers) {
    const client = this.#client
    const config = this.#config
    // READY only includes a partial application. Resolve delivery before accepting messages.
    try {
      const app = await client.rest.setToken(config.token).get(Routes.currentApplication())
      const { interactions_endpoint_url } = z
        .object({ interactions_endpoint_url: z.string().nullish() })
        .parse(app)
      this.interactionDelivery = interactions_endpoint_url ? 'http' : 'gateway'
    } catch (error) {
      if (this.#closed) return
      if (error instanceof Error && 'status' in error && error.status === 401) return handlers.failed('auth')
      this.interactionDelivery = 'unknown'
    }
    if (this.#closed) return
    let ready = false
    const offline = new Set<number>()
    const resume = (id: number) => {
      if (offline.delete(id) && !offline.size && ready && client.user) handlers.ready(userInfo(client.user))
    }
    client.on(Events.ShardReconnecting, (id) => {
      offline.add(id)
      handlers.reconnecting()
    })
    client.on(Events.ShardReady, resume)
    client.on(Events.ShardResume, resume)
    client.on(Events.ShardDisconnect, (event, id) => {
      if (this.#closed) return
      if (event.code === 4004) return handlers.failed('auth')
      if (event.code === 4013 || event.code === 4014) return handlers.failed('intent')
      if (event.code >= 4010 && event.code <= 4012) return handlers.failed('gateway')
      offline.add(id)
      handlers.reconnecting()
    })
    client.on(Events.Error, () => handlers.failed('network'))
    client.on(Events.Invalidated, () => handlers.failed('network'))
    client.once(Events.ClientReady, (loggedIn) => {
      if (this.#closed) return
      ready = true
      handlers.ready(userInfo(loggedIn.user))
      if (config.slashCommands && this.interactionDelivery !== 'http') {
        // Discord upserts a command of the same name, preserving other application commands.
        void loggedIn.application.commands
          .create(
            {
              name: 'asa',
              description: '运行 AsaBot 命令',
              options: [
                {
                  name: 'command',
                  type: ApplicationCommandOptionType.String,
                  description: '命令和参数，例如 help',
                  required: true,
                },
                {
                  name: 'file',
                  type: ApplicationCommandOptionType.Attachment,
                  description: '传给命令的附件',
                },
              ],
            },
            config.commandGuildId,
          )
          .catch(() => handlers.failed('registration'))
      }
    })
    // The high-level SDK events omit uncached messages, users or reactions.
    client.on(Events.Raw, (packet: GatewayDispatchPayload) => {
      if (this.#closed || !ready) return
      let notice: DiscordNotice | undefined
      try {
        notice = parseNotice(packet.t, packet.d, (id) => {
          const channel = client.channels.cache.get(id)
          return channel?.isThread() ? (channel.parentId ?? undefined) : undefined
        })
      } catch {
        handlers.invalidNotice(packet.t)
        return
      }
      if (notice) handlers.notice(notice)
    })
    client.on(Events.MessageCreate, (message) => {
      if (
        message.webhookId ||
        message.system ||
        (message.author.bot && message.author.id !== client.user?.id)
      )
        return
      handlers.message(messageInfo(message))
    })
    const handleInteraction = async (interaction: Interaction) => {
      if (!interaction.channelId) return
      const location = {
        guildId: interaction.guildId ?? undefined,
        channelId: interaction.channelId,
        parentId: interaction.channel?.isThread() ? (interaction.channel.parentId ?? undefined) : undefined,
      }
      if (interaction.isChatInputCommand() && interaction.commandName === 'asa' && config.slashCommands) {
        const file = interaction.options.getAttachment('file')
        const text = interaction.options.getString('command')?.trim() ?? ''
        if (!text || (config.commandGuildId && config.commandGuildId !== interaction.guildId)) {
          await interaction.reply({ content: '请检查命令参数和注册范围。', flags: MessageFlags.Ephemeral })
          return
        }
        const command = text.startsWith(config.commandPrefix)
          ? text.slice(config.commandPrefix.length)
          : text.replace(/^\//, '')
        await handlers.command({
          ...location,
          id: interaction.id,
          author: userInfo(interaction.user),
          role:
            interaction.guild?.ownerId === interaction.user.id
              ? 'owner'
              : interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)
                ? 'admin'
                : 'member',
          time: interaction.createdTimestamp,
          text: config.commandPrefix + command,
          attachments: file ? [attachmentInfo(file)] : [],
          defer: async () => {
            await interaction.deferReply()
          },
          respond: async (payload) => {
            const sent = await interaction.editReply(payload)
            const key = messageKey(sent.channelId, sent.id)
            if (!this.#closed) {
              this.#originals.set(key, {
                webhook: interaction.webhook,
                expiresAt: interaction.createdTimestamp + 15 * 60_000,
              })
              for (const [id, entry] of this.#originals) {
                if (this.#originals.size <= 4096 && entry.expiresAt > Date.now()) break
                this.#originals.delete(id)
              }
            }
            return key
          },
        })
      } else if (
        (interaction.isButton() || interaction.isStringSelectMenu()) &&
        interaction.customId.startsWith('asa:')
      ) {
        await handlers.component({
          ...location,
          eventId: interaction.id,
          userId: interaction.user.id,
          messageId: messageKey(interaction.channelId, interaction.message.id),
          customId: interaction.customId,
          values: interaction.isStringSelectMenu() ? interaction.values : undefined,
          defer: async () => {
            await interaction.deferUpdate()
          },
          expired: async () => {
            await interaction.followUp({ content: '此交互已结束。', flags: MessageFlags.Ephemeral })
          },
        })
      }
    }
    client.on(Events.InteractionCreate, (interaction) => {
      void handleInteraction(interaction).catch(() => handlers.interactionError(interaction.id))
    })
    try {
      await client.login(config.token)
    } catch (error) {
      if (this.#closed) return
      if (error instanceof Error && 'code' in error && error.code === 'TokenInvalid') handlers.failed('auth')
      else if (error instanceof Error && /disallowed intents|invalid intents/i.test(error.message))
        handlers.failed('intent')
      else handlers.failed('network')
    }
  }

  async close() {
    this.#closed = true
    this.#originals.clear()
    await this.#client.destroy()
  }

  #original(key: string) {
    const original = this.#originals.get(key)
    if (!original) return undefined
    if (original.expiresAt > Date.now()) return original.webhook
    this.#originals.delete(key)
    return undefined
  }

  async #channel(id: string) {
    if (!/^\d{1,20}$/.test(id)) throw new DiscordError(400)
    const channel = await this.#client.channels.fetch(id)
    if (!channel?.isSendable()) throw new DiscordError(404)
    return channel
  }

  async send(target: MessageTarget, { replyId, ...body }: DiscordDelivery) {
    if (!/^\d{1,20}$/.test(target.id)) throw new DiscordError(400)
    const channel =
      target.type === 'private'
        ? await this.#client.users.createDM(target.id)
        : await this.#channel(target.thread?.id ?? target.id)
    if (
      target.type === 'group' &&
      (channel.isDMBased() || (target.thread && (!channel.isThread() || channel.parentId !== target.id)))
    )
      throw new DiscordError(404)
    const reply = replyId && messageAddress(replyId)
    if (reply && reply.channelId !== channel.id) throw new DiscordError(400)
    const sent = await channel.send({
      ...body,
      ...(reply && { reply: { messageReference: reply.id, failIfNotExists: false } }),
    })
    return messageKey(channel.id, sent.id)
  }

  async edit(key: string, payload: DiscordDelivery) {
    const original = this.#original(key)
    if (original) {
      await original.editMessage('@original', payload)
      return
    }
    const { channelId, id } = messageAddress(key)
    await (await this.#channel(channelId)).messages.edit(id, payload)
  }

  async delete(key: string) {
    const original = this.#original(key)
    if (original) {
      await original.deleteMessage('@original')
      this.#originals.delete(key)
      return
    }
    const { channelId, id } = messageAddress(key)
    await (await this.#channel(channelId)).messages.delete(id)
  }

  async get(key: string) {
    const { channelId, id } = messageAddress(key)
    return messageInfo(await (await this.#channel(channelId)).messages.fetch({ message: id, force: true }))
  }

  async groups(): Promise<GroupInfo[]> {
    const groups: GroupInfo[] = []
    for (const guild of this.#client.guilds.cache.values()) {
      if (!guild.available) continue
      for (const channel of guild.channels.cache.values()) {
        if (!channel.isSendable() || channel.isThread() || !channel.viewable) continue
        groups.push({
          groupId: channel.id,
          groupName: channel.name,
          guildId: guild.id,
          guildName: guild.name,
        })
      }
    }
    return groups
  }

  async #guildChannel(groupId: string) {
    const channel = await this.#client.channels.fetch(groupId)
    if (!channel || channel.isDMBased() || channel.isThread() || !channel.viewable)
      throw new DiscordError(404)
    return channel
  }

  async member(groupId: string, userId: string) {
    const channel = await this.#guildChannel(groupId)
    const member = await channel.guild.members.fetch({ user: userId, force: true, cache: false })
    if (!channel.permissionsFor(member).has(PermissionFlagsBits.ViewChannel)) throw new DiscordError(404)
    return memberInfo(groupId, member)
  }

  async members(groupId: string) {
    const channel = await this.#guildChannel(groupId)
    const result: GroupMemberInfo[] = []
    let after: string | undefined
    while (!this.#closed) {
      const page = await channel.guild.members.list({ limit: 1000, after, cache: false })
      for (const member of page.values()) {
        if (channel.permissionsFor(member).has(PermissionFlagsBits.ViewChannel))
          result.push(memberInfo(groupId, member))
      }
      if (page.size < 1000) return result
      const cursor = page.lastKey()
      if (!cursor || (after && BigInt(cursor) <= BigInt(after))) throw new DiscordError(502)
      after = cursor
    }
    throw new DiscordError()
  }

  async execute(input: DiscordOperation) {
    if ('messageId' in input) {
      const { channelId, id } = messageAddress(input.messageId)
      const channel = await this.#channel(channelId)
      switch (input.action) {
        case 'addReaction':
        case 'removeReaction': {
          const emoji = input.emoji.includes(':') ? input.emoji : encodeURIComponent(input.emoji)
          const route = Routes.channelMessageOwnReaction(channelId, id, emoji)
          if (input.action === 'addReaction') await this.#client.rest.put(route)
          else await this.#client.rest.delete(route)
          return
        }
        case 'pinMessage':
          return channel.messages.pin(id)
        case 'unpinMessage':
          return channel.messages.unpin(id)
        case 'endPoll':
          await channel.messages.endPoll(id)
          return
        case 'startThread': {
          const source = await channel.messages.fetch(id)
          const thread = await source.startThread({ name: input.name })
          return { id: thread.id, rootMessageId: thread.id }
        }
      }
    }
    if ('threadId' in input) {
      const thread = await this.#channel(input.threadId)
      if (!thread.isThread() || thread.parentId !== input.groupId) throw new DiscordError(404)
      if (input.action === 'setThreadArchived') await thread.setArchived(input.archived)
      else if (input.action === 'joinThread') await thread.join()
      else await thread.leave()
      return
    }
    const { guild } = await this.#guildChannel(input.groupId)
    switch (input.action) {
      case 'listRoles': {
        const roles = await guild.roles.fetch()
        return roles.map((role) => ({
          id: role.id,
          name: role.name,
          position: role.position,
          managed: role.managed,
          permissions: role.permissions.bitfield.toString(),
        }))
      }
      case 'addMemberRole':
      case 'removeMemberRole': {
        const route = Routes.guildMemberRole(guild.id, input.userId, input.roleId)
        if (input.action === 'addMemberRole') await this.#client.rest.put(route)
        else await this.#client.rest.delete(route)
        return
      }
      case 'muteMember':
        await guild.members.edit(input.userId, {
          communicationDisabledUntil: input.duration === 0 ? null : Date.now() + input.duration,
        })
        return
      case 'kickMember':
        await guild.members.kick(input.userId)
        return
      case 'setMemberCard':
        await guild.members.edit(input.userId, { nick: input.card || null })
        return
    }
  }
}
