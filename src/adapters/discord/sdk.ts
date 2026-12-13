import {
  ApplicationCommandOptionType,
  type Attachment,
  Client,
  Events,
  GatewayIntentBits,
  type Interaction,
  type InteractionWebhook,
  type Message,
  MessageFlags,
  Partials,
  PermissionFlagsBits,
  type User,
} from 'discord.js'
import type { MessageTarget } from '../../core/bot.ts'
import type { DiscordConfig } from './config.ts'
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
      if (config.slashCommands) {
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
}
