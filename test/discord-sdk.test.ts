import { randomUUID } from 'node:crypto'
import { Client, Events, GatewayIntentBits } from 'discord.js'
import { afterEach, expect, it, vi } from 'vitest'
import { discordSchema } from '../src/adapters/discord/config.ts'
import { DiscordGateway } from '../src/adapters/discord/sdk.ts'
import type { DiscordHandlers } from '../src/adapters/discord/transport.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

it('configures Gateway intents, upserts the scoped /asa command and maps a thread interaction', async () => {
  const token = randomUUID()
  const login = vi.spyOn(Client.prototype, 'login').mockResolvedValue(token)
  const sdk = new DiscordGateway(discordSchema.parse({ token, commandGuildId: '111', messageContent: true }))
  const pending = Promise.withResolvers<void>()
  const handlers: DiscordHandlers = {
    ready: vi.fn(),
    reconnecting: vi.fn(),
    failed: vi.fn(),
    message: vi.fn(),
    component: vi.fn(),
    interactionError: vi.fn(),
    command: vi.fn(async (command) => {
      await command.defer()
      await command.respond({ content: '收到' })
      pending.resolve()
    }),
  }
  await sdk.start(handlers)
  try {
    const client = login.mock.contexts[0]
    if (!(client instanceof Client)) throw new Error('Gateway client missing')
    expect(client.options.intents.has(GatewayIntentBits.MessageContent)).toBe(true)
    const create = vi.fn(async () => {})
    const user = { id: '222', displayName: 'Asa', displayAvatarURL: () => '' }
    Reflect.apply(client.emit, client, [Events.ClientReady, { user, application: { commands: { create } } }])
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: 'asa' }), '111')
    const deferReply = vi.fn(async () => {})
    const editReply = vi.fn(async () => ({ channelId: '333', id: '444' }))
    const webhook = { editMessage: vi.fn(), deleteMessage: vi.fn() }
    Reflect.apply(client.emit, client, [
      Events.InteractionCreate,
      {
        id: '555',
        webhook,
        user,
        guildId: '111',
        channelId: '333',
        channel: { isThread: () => true, parentId: '777' },
        commandName: 'asa',
        isChatInputCommand: () => true,
        createdTimestamp: Date.now(),
        options: { getString: () => 'help', getAttachment: () => null },
        deferReply,
        editReply,
      },
    ])
    await pending.promise
    expect(handlers.command).toHaveBeenCalledWith(
      expect.objectContaining({ text: '/help', parentId: '777', channelId: '333' }),
    )
    expect(deferReply).toHaveBeenCalledOnce()
    expect(editReply).toHaveBeenCalledWith({ content: '收到' })
    await sdk.edit('333:444', { content: '完成' })
    expect(webhook.editMessage).toHaveBeenCalledWith('@original', { content: '完成' })
    await sdk.delete('333:444')
    expect(webhook.deleteMessage).toHaveBeenCalledWith('@original')
    expect(handlers.interactionError).not.toHaveBeenCalled()
  } finally {
    await sdk.close()
  }
})
