import { randomUUID } from 'node:crypto'
import { Client, Events, GatewayIntentBits, REST } from 'discord.js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { discordSchema } from '../src/adapters/discord/config.ts'
import { DiscordGateway } from '../src/adapters/discord/sdk.ts'
import type { DiscordHandlers } from '../src/adapters/discord/transport.ts'

beforeEach(() => {
  vi.spyOn(REST.prototype, 'get').mockResolvedValueOnce({ interactions_endpoint_url: null })
})

afterEach(() => {
  vi.restoreAllMocks()
})

it('uses guild routes for channel management, filters paged members by visibility and checks thread parents', async () => {
  const token = randomUUID()
  const login = vi.spyOn(Client.prototype, 'login').mockResolvedValue(token)
  const sdk = new DiscordGateway(discordSchema.parse({ token, guildMembers: true, slashCommands: false }))
  await sdk.start({
    ready: vi.fn(),
    reconnecting: vi.fn(),
    failed: vi.fn(),
    message: vi.fn(),
    notice: vi.fn(),
    invalidNotice: vi.fn(),
    command: vi.fn(),
    component: vi.fn(),
    interactionError: vi.fn(),
  })
  try {
    const client = login.mock.contexts[0]
    if (!(client instanceof Client)) throw new Error('Gateway client missing')
    const member = (id: string) => ({
      user: { id, username: `member${id}`, discriminator: '0', avatar: null },
      roles: [],
    })
    Reflect.set(client, 'user', member('111').user)
    const get = vi.spyOn(client.rest, 'get').mockResolvedValueOnce({
      id: '444',
      name: 'test',
      owner_id: '111',
      roles: [{ id: '444', name: '@everyone', permissions: '1024' }],
      channels: [
        {
          id: '333',
          guild_id: '444',
          type: 0,
          name: 'general',
          permission_overwrites: [{ type: 1, id: '1000', allow: '0', deny: '1024' }],
        },
      ],
      threads: [{ id: '555', guild_id: '444', parent_id: '333', type: 11, name: 'thread' }],
      members: [member('111')],
    })
    await client.guilds.fetch('444')
    expect(await sdk.groups()).toMatchObject([{ groupId: '333', groupName: 'general', guildId: '444' }])
    const pages: (string | null | undefined)[] = []
    get.mockImplementation(async (path, options) => {
      if (path === '/guilds/444/members') {
        const after = options?.query?.get('after')
        pages.push(after)
        return after ? [member('2000')] : Array.from({ length: 1000 }, (_, i) => member(String(1000 + i)))
      }
      throw new Error(`unexpected route ${path}`)
    })
    const members = await sdk.members('333')
    expect(pages).toEqual([null, '1999'])
    expect(members).toHaveLength(1000)
    expect(members[0]?.userId).toBe('1001')
    expect(members.at(-1)?.userId).toBe('2000')
    const patch = vi.spyOn(client.rest, 'patch').mockResolvedValue(member('222'))
    const put = vi.spyOn(client.rest, 'put').mockResolvedValue(undefined)
    const remove = vi.spyOn(client.rest, 'delete').mockResolvedValue(undefined)
    const target = { groupId: '333', userId: '222' }
    await sdk.execute({ action: 'muteMember', ...target, duration: 0 })
    expect(patch).toHaveBeenCalledWith(
      '/guilds/444/members/222',
      expect.objectContaining({ body: expect.objectContaining({ communication_disabled_until: null }) }),
    )
    await sdk.execute({ action: 'addMemberRole', ...target, roleId: '777' })
    expect(put).toHaveBeenCalledWith('/guilds/444/members/222/roles/777')
    await sdk.execute({ action: 'removeReaction', messageId: '333:888', emoji: '👍' })
    expect(remove).toHaveBeenCalledWith(
      `/channels/333/messages/888/reactions/${encodeURIComponent('👍')}/@me`,
    )
    await expect(
      sdk.execute({ action: 'joinThread', groupId: '999', threadId: '555' }),
    ).rejects.toMatchObject({ status: 404 })
  } finally {
    await sdk.close()
  }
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
    notice: vi.fn(),
    invalidNotice: vi.fn(),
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
