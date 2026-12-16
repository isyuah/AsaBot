import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, Events, GatewayIntentBits, REST } from 'discord.js'
import pino from 'pino'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DiscordAdapter,
  type DiscordCommand,
  type DiscordHandlers,
  type DiscordMessage,
  type DiscordTransport,
  discordDefinition,
  discordSchema,
  isDiscordNotice,
} from '../src/adapters/discord/index.ts'
import { DiscordGateway } from '../src/adapters/discord/sdk.ts'
import { configSchema } from '../src/core/config/schema.ts'
import { createApp, definePlugin, type Session, seg } from '../src/index.ts'

const cleanup: (() => Promise<void>)[] = []
const self = { userId: '111', nickname: '机器人' }
const author = { userId: '222', nickname: '用户' }

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  vi.restoreAllMocks()
})

function message(text: string, fields: Partial<DiscordMessage> = {}): DiscordMessage {
  return {
    id: '500',
    channelId: '333',
    guildId: '444',
    author,
    text,
    attachments: [],
    time: Date.now(),
    ...fields,
  }
}

function command(text: string, id: string): DiscordCommand {
  return { ...message(text, { id }), defer: vi.fn(async () => {}), respond: vi.fn(async () => `333:${id}9`) }
}

class Gateway implements DiscordTransport {
  interactionDelivery: 'gateway' | 'http' = 'gateway'
  callbacks?: DiscordHandlers
  get events() {
    if (!this.callbacks) throw new Error('尚未启动')
    return this.callbacks
  }
  async start(handlers: DiscordHandlers) {
    this.callbacks = handlers
    handlers.ready(self)
  }
  close = vi.fn(async () => {})
  send = vi.fn<DiscordTransport['send']>(async () => '333:999')
  edit = vi.fn<DiscordTransport['edit']>(async () => {})
  delete = vi.fn<DiscordTransport['delete']>(async () => {})
  get = vi.fn<DiscordTransport['get']>(async () => message('原文', { id: '123' }))
  groups = vi.fn<DiscordTransport['groups']>(async () => [])
  member = vi.fn<DiscordTransport['member']>(async (groupId) => ({ groupId, ...author }))
  members = vi.fn<DiscordTransport['members']>(async () => [])
  execute = vi.fn<DiscordTransport['execute']>(async () => {})
}

async function fixture(plugin?: ReturnType<typeof definePlugin>, useSdk = false, endpoint?: string) {
  const dataDir = await mkdtemp(join(tmpdir(), 'asabot-discord-'))
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }))
  const gateway = new Gateway()
  if (endpoint) gateway.interactionDelivery = 'http'
  const logs: string[] = []
  const config = { token: randomUUID(), guildMembers: useSdk, slashCommands: !useSdk || !!endpoint }
  if (useSdk)
    vi.spyOn(REST.prototype, 'get').mockResolvedValue({ interactions_endpoint_url: endpoint ?? null })
  const application = { commands: { create: vi.fn(async () => {}) } }
  const login = useSdk ? vi.spyOn(Client.prototype, 'login').mockResolvedValue(config.token) : undefined
  const app = createApp(
    configSchema.parse({
      dataDir,
      pluginLoader: { dirs: [], hotReload: false },
      connections: [{ id: 'test', adapter: 'discord-fixture', name: 'Discord', enabled: true, config }],
    }),
    {
      logger: pino({ level: 'debug' }, { write: (line) => logs.push(line) }),
      adapters: [
        {
          source: 'test',
          definition: {
            ...discordDefinition,
            id: 'discord-fixture',
            create(input, host) {
              return new DiscordAdapter(discordSchema.parse(input), host, {
                createTransport: (settings) => (useSdk ? new DiscordGateway(settings) : gateway),
              })
            },
          },
        },
      ],
    },
  )
  const sessions: Session[] = []
  app.events.on('message', (session) => {
    sessions.push(session)
  })
  if (plugin) app.plugins.register(plugin)
  cleanup.push(() => app.stop())
  await app.start()
  if (login) await vi.waitFor(() => expect(login).toHaveBeenCalled())
  const client = login?.mock.contexts[0]
  if (client instanceof Client) {
    Reflect.apply(client.emit, client, [
      Events.ClientReady,
      { application, user: { id: self.userId, displayName: self.nickname, displayAvatarURL: () => '' } },
    ])
  }
  const bot = app.getBot('discord', self.userId)
  if (!bot) throw new Error('机器人未注册')
  if (plugin) app.plugins.setBotEnabled(plugin.name, bot, true)
  return { app, gateway, bot, sessions, logs, config, client, application }
}

describe('Discord', () => {
  it('keeps messages online but avoids registering commands or offering cards routed to an HTTP endpoint', async () => {
    const endpoint = `https://example.org/${randomUUID()}`
    const { application, bot, logs } = await fixture(undefined, true, endpoint)
    expect(bot.status).toBe('online')
    expect(bot.capabilities.actions).not.toContain('interaction.cards')
    expect(application.commands.create).not.toHaveBeenCalled()
    expect(logs.join('')).toContain('Interactions Endpoint URL')
    expect(logs.join('')).not.toContain(endpoint)
  })

  it('completes a confirmation by text when Discord delivers interactions elsewhere', async () => {
    const { gateway, app } = await fixture(
      definePlugin({
        name: 'discord-confirm',
        setup(ctx) {
          ctx.command('confirm').action(async ({ session }) => {
            const result = await session.ui.confirm({ title: '确认' })
            return result.status === 'submitted' ? String(result.value) : result.status
          })
        },
      }),
      false,
      'https://example.org/discord',
    )
    gateway.events.message(message('/confirm'))
    await app.whenIdle()
    expect(gateway.send.mock.calls[0]?.[1].components).toBeUndefined()
    gateway.events.message(message('是', { id: '501' }))
    await app.whenIdle()
    expect(gateway.send.mock.calls.at(-1)?.[1].content).toBe('true')
  })

  it('delivers uncached gateway notices to plugins without replaying commands or disclosing nested tokens', async () => {
    const notices: unknown[] = []
    const { client, app, sessions, logs } = await fixture(
      definePlugin({
        name: 'discord-notices',
        setup(ctx) {
          ctx.on('notice.discord', (event) => {
            if (!isDiscordNotice(event)) return
            const { name, guildId, channelId, groupId, thread, userId, messageId, messageIds, raw } = event
            notices.push({ name, guildId, channelId, groupId, thread, userId, messageId, messageIds, raw })
          })
        },
      }),
      true,
    )
    if (!(client instanceof Client)) throw new Error('Gateway client missing')
    expect(
      client.options.intents.has([
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.DirectMessagePolls,
      ]),
    ).toBe(true)
    const dispatch = (t: string, d: unknown) => Reflect.apply(client.emit, client, [Events.Raw, { t, d }])
    const channel = { guild_id: '444', channel_id: '333' }
    const secret = randomUUID()
    dispatch('MESSAGE_UPDATE', { ...channel, id: '500', content: '/help', attachments: [{ url: secret }] })
    dispatch('MESSAGE_DELETE', { ...channel, id: '501' })
    dispatch('MESSAGE_DELETE_BULK', { ...channel, ids: ['502', '503'] })
    dispatch('MESSAGE_REACTION_ADD', {
      channel_id: '888',
      message_id: '504',
      user_id: '222',
      emoji: { id: null, name: '👍' },
    })
    dispatch('MESSAGE_POLL_VOTE_REMOVE', { ...channel, message_id: '505', answer_id: 3, user_id: '222' })
    dispatch('GUILD_MEMBER_UPDATE', { guild_id: '444', user: { id: '222', token: secret }, roles: ['123'] })
    dispatch('THREAD_DELETE', { guild_id: '444', id: '555', type: 11, parent_id: '333' })
    dispatch('GUILD_DELETE', { id: '444', unavailable: true })
    dispatch('INTERACTION_CREATE', { token: secret })
    dispatch('MESSAGE_REACTION_ADD', { ...channel, message_id: '506', token: secret })
    await app.whenIdle()
    expect(sessions).toHaveLength(0)
    expect(notices).toMatchObject([
      { name: 'notice.discord.message.updated', messageId: '333:500', raw: { content: '/help' } },
      { name: 'notice.discord.message.deleted', messageId: '333:501', groupId: '333' },
      { name: 'notice.discord.message.bulkDeleted', messageIds: ['333:502', '333:503'] },
      { name: 'notice.discord.reaction.added', messageId: '888:504', userId: '222', groupId: undefined },
      { name: 'notice.discord.poll.voteRemoved', userId: '222', raw: { answer_id: 3 } },
      { name: 'notice.discord.member.updated', guildId: '444', userId: '222', groupId: undefined },
      { name: 'notice.discord.thread.deleted', groupId: '333', thread: { id: '555' } },
      { name: 'notice.discord.guild.unavailable', guildId: '444' },
    ])
    expect(JSON.stringify(notices)).not.toContain(secret)
    expect(logs.join('')).not.toContain(secret)
  })

  it('validates management operations and the member intent before sending requests', async () => {
    const { bot, gateway, config } = await fixture()
    expect(bot.capabilities.actions).not.toContain('getGroupMembers')
    await expect(bot.getGroupMembers('333')).rejects.toThrow()
    expect(gateway.members).not.toHaveBeenCalled()
    await expect(bot.kickMember('333', '222', { rejectRequest: true })).rejects.toThrow()
    await expect(bot.muteMember('333', '222', 28 * 86400_000 + 1)).rejects.toMatchObject({ status: 400 })
    await expect(
      bot.call('addMemberRole', { groupId: '333', userId: '222', roleId: '../' }),
    ).rejects.toMatchObject({ status: 400 })
    await expect(bot.call('other', { action: 'kickMember' })).rejects.toThrow()
    expect(gateway.execute).not.toHaveBeenCalled()
    gateway.execute.mockRejectedValueOnce(
      Object.assign(new Error(config.token), { status: 403, code: 50013 }),
    )
    const failed = bot.muteMember('333', '222', 0)
    await expect(failed).rejects.toMatchObject({ status: 403, code: 50013 })
    await expect(failed).rejects.not.toThrow(config.token)
    await bot.setMemberCard('333', '222', '')
    expect(gateway.execute).toHaveBeenCalledWith({
      action: 'setMemberCard',
      groupId: '333',
      userId: '222',
      card: '',
    })
  })

  it('isolates direct messages, guild threads, duplicate dispatches and bot mentions', async () => {
    const { gateway, sessions, app } = await fixture()
    const thread = message('<@!111> hello', { parentId: '101', replyId: '123' })
    gateway.events.message(thread)
    gateway.events.message(thread)
    gateway.events.message(message('自己', { author: self, id: '501' }))
    gateway.events.message(message('私信', { guildId: undefined, id: '502' }))
    await app.whenIdle()
    expect(sessions).toHaveLength(2)
    expect(sessions[0]).toMatchObject({
      toMe: true,
      groupId: '101',
      messageId: '333:500',
      message: [seg.reply('333:123'), seg.at('111'), seg.text(' hello')],
      thread: { id: '333', rootMessageId: '333' },
    })
    expect(sessions[1]?.target).toMatchObject({ type: 'private', id: author.userId })
    await sessions[0]?.reply('回答')
    expect(gateway.send).toHaveBeenCalledWith(
      expect.objectContaining({ id: '101', thread: { id: '333', rootMessageId: '333' } }),
      expect.objectContaining({ replyId: '333:500', content: '回答' }),
    )
  })

  it('keeps concurrent slash responses attached to the right command, editing the initial progress reply', async () => {
    const { gateway } = await fixture(
      definePlugin({
        name: 'discord-test',
        setup(ctx) {
          ctx.command('work <value>').action(async ({ session, args }) => {
            const progress = await session.progress(`开始${args.value}`)
            await progress.finish(`完成${args.value}`)
          })
        },
      }),
    )
    const first = command('/work 甲', '501')
    const second = command('/work 乙', '502')
    await Promise.all([gateway.events.command(first), gateway.events.command(second)])
    await gateway.events.command(first)
    expect(first.defer).toHaveBeenCalledOnce()
    expect(first.respond).toHaveBeenCalledWith(expect.objectContaining({ content: '开始甲' }))
    expect(second.respond).toHaveBeenCalledWith(expect.objectContaining({ content: '开始乙' }))
    expect(gateway.edit).toHaveBeenCalledWith('333:5019', expect.objectContaining({ content: '完成甲' }))
    expect(gateway.edit).toHaveBeenCalledWith('333:5029', expect.objectContaining({ content: '完成乙' }))
    expect(gateway.send).not.toHaveBeenCalled()
  })

  it('submits a native select menu once and acknowledges stale components', async () => {
    let result: unknown
    const { gateway, app } = await fixture(
      definePlugin({
        name: 'discord-test',
        setup(ctx) {
          ctx.command('chooseitem').action(async ({ session }) => {
            result = await session.ui.select({
              title: '选一个',
              prompt: 'a'.repeat(1200),
              options: [{ id: 'one', label: '一', value: 1 }],
            })
          })
        },
      }),
    )
    gateway.events.message(message('/chooseitem'))
    await app.whenIdle()
    const payload = gateway.send.mock.calls[0]?.[1]
    const customId = JSON.stringify(payload)?.match(/"custom_id":"(asa:[^"]+:select)"/)?.[1]
    if (!customId) throw new Error('菜单未发送')
    const action = {
      guildId: '444',
      channelId: '333',
      eventId: '301',
      messageId: '333:999',
      userId: '222',
      customId,
      values: ['one'],
      defer: vi.fn(async () => {}),
      expired: vi.fn(async () => {}),
    }
    await gateway.events.component({ ...action, userId: '777', eventId: '300' })
    expect(result).toBeUndefined()
    await gateway.events.component(action)
    await app.whenIdle()
    expect(result).toMatchObject({ status: 'submitted', value: 1 })
    await gateway.events.component({ ...action, eventId: '302' })
    expect(action.expired).toHaveBeenCalledOnce()
  })

  it('reads quoted attachments without disclosing signed URLs, limits uploads and avoids implicit mass pings', async () => {
    const { gateway, app, bot } = await fixture()
    const secret = randomUUID()
    const url = `https://cdn.discordapp.com/attachments/a/b/image.png?hm=${secret}`
    gateway.get.mockResolvedValue(
      message('', {
        id: '123',
        attachments: [{ name: 'image.png', size: 4, contentType: 'image/png', url }],
      }),
    )
    const fetch = vi.fn(async () => new Response('data'))
    vi.stubGlobal('fetch', fetch)
    const result = Promise.withResolvers<void>()
    app.events.on('message', async (session) => {
      try {
        const [ref] = await session.media.list({ source: 'reply' })
        if (!ref) throw new Error('引用未解析')
        expect(ref).toMatchObject({ source: 'reply', kind: 'image', size: 4 })
        expect(JSON.stringify(ref)).not.toContain(secret)
        await expect(session.media.read(ref, { maxBytes: 2 })).rejects.toMatchObject({ code: 'TOO_LARGE' })
        expect((await session.media.read(ref)).data.toString()).toBe('data')
        result.resolve()
      } catch (err) {
        result.reject(err)
      }
    })
    gateway.events.message(message('图片', { replyId: '123' }))
    await result.promise
    await bot.sendGroup('333', [
      seg.text('@everyone'),
      seg.at('222'),
      seg.file('base64://ZGF0YQ==', { name: 'x.txt' }),
    ])
    expect(gateway.send).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        allowedMentions: { parse: [], users: ['222'], repliedUser: false },
        files: [{ attachment: Buffer.from('data'), name: 'x.txt' }],
      }),
    )
  })

  it('reads, streams and forwards CDN handles when only the default network route reaches Discord', async () => {
    const { gateway, app, bot } = await fixture()
    const url = `https://cdn.discordapp.com/attachments/333/500/test.txt?hm=${randomUUID()}`
    const bytes = Buffer.from('attachment')
    vi.stubGlobal('fetch', async (input: URL, init: RequestInit & { dispatcher?: unknown }) => {
      if (init.dispatcher || input.href !== url || init.redirect !== 'error')
        throw new TypeError('fetch failed')
      return new Response(bytes)
    })
    const result = Promise.withResolvers<void>()
    app.events.on('message', async (session) => {
      try {
        const [ref] = await session.media.list()
        if (!ref) throw new Error('Missing attachment')
        expect((await session.media.read(ref)).data).toEqual(bytes)
        const stream = await session.media.open(ref)
        const chunks: Uint8Array[] = []
        for await (const chunk of stream.chunks) chunks.push(chunk)
        expect(Buffer.concat(chunks)).toEqual(bytes)
        await session.send(session.message)
        result.resolve()
      } catch (err) {
        result.reject(err)
      }
    })
    gateway.events.message(message('', { attachments: [{ name: 'test.txt', size: bytes.length, url }] }))
    await result.promise
    expect(gateway.send).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ files: [{ name: 'test.txt', attachment: bytes }] }),
    )
    await expect(bot.sendGroup('333', seg.file(url))).rejects.toThrow()
  })

  it('preserves confirmations on partial sends and redacts SDK diagnostics', async () => {
    const { bot, gateway, config, logs, app } = await fixture()
    app.plugins.setBotEnabled('long-message', bot, false)
    gateway.send
      .mockResolvedValueOnce('333:1')
      .mockRejectedValueOnce(Object.assign(new Error(config.token), { status: 429 }))
    const result = bot.sendGroup('333', `${'x'.repeat(1999)}😃`)
    await expect(result).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      outcome: 'partial',
      confirmedMessageIds: ['333:1'],
    })
    expect(gateway.send.mock.calls[1]?.[1].content).toBe('😃')
    expect(logs.join('')).not.toContain(config.token)
  })

  it('resumes a gateway and ignores events after permanent auth failures', async () => {
    const { gateway, app, bot, sessions } = await fixture()
    gateway.events.reconnecting()
    expect(bot.status).toBe('connecting')
    gateway.events.ready(self)
    expect(bot.status).toBe('online')
    gateway.events.failed('auth')
    gateway.events.message(message('已关闭'))
    gateway.events.ready(self)
    await app.whenIdle()
    expect(gateway.close).toHaveBeenCalledOnce()
    expect(bot.status).toBe('offline')
    expect(app.getBot('discord', '111')).toBeUndefined()
    expect(sessions).toHaveLength(0)
  })

  it('finishes an unanswered slash command while an unrelated dispatch is still busy', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { gateway } = await fixture(
      definePlugin({
        name: 'discord-block',
        setup(ctx) {
          ctx.command('block').action(async () => {
            started.resolve()
            await release.promise
          })
          ctx.command('quiet').action(() => {})
        },
      }),
    )
    gateway.events.message(message('/block'))
    await started.promise
    const silent = command('/quiet', '808')
    try {
      await gateway.events.command(silent)
      expect(silent.respond).toHaveBeenCalledOnce()
    } finally {
      release.resolve()
    }
  })
})
