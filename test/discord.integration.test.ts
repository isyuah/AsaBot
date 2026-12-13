import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
} from '../src/adapters/discord/index.ts'
import { configSchema } from '../src/core/config/schema.ts'
import { createApp, definePlugin, type Session, seg } from '../src/index.ts'

const cleanup: (() => Promise<void>)[] = []
const self = { userId: '111', nickname: '机器人' }
const author = { userId: '222', nickname: '用户' }

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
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
}

async function fixture(plugin?: ReturnType<typeof definePlugin>) {
  const dataDir = await mkdtemp(join(tmpdir(), 'asabot-discord-'))
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }))
  const gateway = new Gateway()
  const logs: string[] = []
  const config = { token: randomUUID() }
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
              return new DiscordAdapter(discordSchema.parse(input), host, { createTransport: () => gateway })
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
  const bot = app.getBot('discord', self.userId)
  if (!bot) throw new Error('机器人未注册')
  if (plugin) app.plugins.setBotEnabled(plugin.name, bot, true)
  return { app, gateway, bot, sessions, logs, config }
}

describe('Discord', () => {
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
