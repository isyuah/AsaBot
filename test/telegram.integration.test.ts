import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pino from 'pino'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  isTelegramSession,
  TelegramAdapter,
  type TelegramSession,
  telegramDefinition,
  telegramSchema,
} from '../src/adapters/telegram/index.ts'
import { configSchema } from '../src/core/config/schema.ts'
import { createApp, definePlugin, seg } from '../src/index.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

const self = { id: 7001, is_bot: true, first_name: 'Asa', username: 'AsaTestBot' }
const user = { id: 31, is_bot: false, first_name: '林' }
const privateChat = { id: 31, type: 'private' }
const group = { id: -100001, type: 'supergroup' }
const topic = { chat: group, is_topic_message: true, message_thread_id: 29 }
const incoming = { message_id: 33, chat: privateChat, from: user, date: 1800000000 }
const answer = (result: unknown) => Response.json({ ok: true, result })
const bodySchema = z.record(z.string(), z.unknown())

class BotApi {
  readonly calls: { method: string; body: Record<string, unknown> }[] = []
  readonly pending: ((value: Response) => void)[] = []
  intercept?: (method: string) => Response | undefined
  aborted = 0
  lastId = 100

  readonly request: typeof fetch = async (input, init) => {
    const method = String(input).split('/').at(-1) ?? ''
    const body =
      init?.body instanceof FormData
        ? Object.fromEntries(init.body)
        : bodySchema.parse(JSON.parse(String(init?.body ?? '{}')))
    this.calls.push({ method, body })
    const intercepted = this.intercept?.(method)
    if (intercepted) return intercepted
    switch (method) {
      case 'getMe':
        return answer(self)
      case 'getUpdates':
        return new Promise<Response>((resolve, reject) => {
          const abort = () => {
            this.aborted++
            reject(new Error('aborted'))
          }
          init?.signal?.addEventListener('abort', abort, { once: true })
          this.pending.push((response) => {
            init?.signal?.removeEventListener('abort', abort)
            resolve(response)
          })
        })
      case 'getFile':
        return answer({ file_path: 'photos/test.jpg', file_size: 4 })
      case 'test.jpg':
        return new Response('data')
      case 'answerCallbackQuery':
      case 'editMessageReplyMarkup':
      case 'deleteMessage':
        return answer(true)
      case 'editMessageText':
        return answer({ message_id: body.message_id })
      default:
        return answer({ message_id: ++this.lastId })
    }
  }

  async push(...items: unknown[]) {
    await vi.waitFor(() => expect(this.pending).toHaveLength(1))
    this.pending.shift()?.(answer(items))
    await vi.waitFor(() => expect(this.pending).toHaveLength(1))
  }

  bodies(method: string) {
    return this.calls.filter((call) => call.method === method).map((call) => call.body)
  }
}

async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'asabot-telegram-'))
  cleanup.push(() => rm(path, { recursive: true, force: true }))
  return path
}

async function fixture(
  options: {
    plugin?: ReturnType<typeof definePlugin>
    directory?: string
    api?: BotApi
    hold?: boolean
  } = {},
) {
  const api = options.api ?? new BotApi()
  const logs: string[] = []
  const token = `${self.id}:${randomUUID()}`
  const config = configSchema.parse({
    dataDir: options.directory ?? (await directory()),
    pluginLoader: { dirs: [], hotReload: false },
    connections: [
      { id: 'primary', name: 'TG', adapter: 'telegram-fixture', enabled: true, config: { token } },
    ],
  })
  const app = createApp(config, {
    logger: pino({ level: 'debug' }, { write: (line) => logs.push(line) }),
    adapters: [
      {
        source: 'test',
        definition: {
          ...telegramDefinition,
          id: 'telegram-fixture',
          create(config, host) {
            return new TelegramAdapter(telegramSchema.parse(config), host, api.request)
          },
        },
      },
    ],
  })
  const sessions: TelegramSession[] = []
  const release = Promise.withResolvers<void>()
  app.events.on('message', async (session) => {
    if (isTelegramSession(session)) sessions.push(session)
    if (options.hold) await release.promise
  })
  if (options.plugin) app.plugins.register(options.plugin)
  cleanup.push(async () => {
    release.resolve()
    await app.stop()
  })
  await app.start()
  return {
    app,
    api,
    token,
    logs,
    sessions,
    session(index = 0) {
      const value = sessions[index]
      if (!value) throw new Error('Missing session')
      return value
    },
  }
}

describe('Telegram Bot API', () => {
  it('routes channel posts without a personal sender and skips edited posts and own echoes', async () => {
    const t = await fixture()
    const chat = { type: 'channel', id: -100099, title: 'Test channel' }
    const post = { chat, date: 1800000000, message_id: 33, text: '/hello@AsaTestBot' }
    await t.api.push({ update_id: 1, channel_post: post })
    await t.app.whenIdle()
    expect(t.api.bodies('getUpdates')[0]?.allowed_updates).toContain('channel_post')
    expect(t.session()).toMatchObject({
      target: { type: 'group', id: '-100099' },
      sender: { userId: '-100099', nickname: chat.title },
      text: '/hello',
      toMe: true,
    })
    await t.session().reply('收到')
    expect(t.api.bodies('sendMessage')[0]).toMatchObject({
      chat_id: '-100099',
      reply_parameters: { message_id: 33 },
    })
    await t.api.push(
      { update_id: 2, channel_post: { ...post, sender_chat: chat, message_id: 101, text: '收到' } },
      { update_id: 3, edited_channel_post: post },
      { update_id: 4, channel_post: { ...post, sender_chat: chat, message_id: 102, text: '新帖' } },
    )
    await t.app.whenIdle()
    expect(t.sessions.map((session) => session.text)).toEqual(['/hello', '新帖'])
  })

  it('persists the poll cursor by bot ID, filters foreign commands, and cancels outstanding polls', async () => {
    const path = await directory()
    const t = await fixture({ directory: path })
    await t.api.push(
      { update_id: 7, message: { ...incoming, text: '/hello@AnotherBot' } },
      { update_id: 8, message: { ...incoming, ...topic, text: '/hello@asatestbot argument' } },
      { update_id: 8, message: { ...incoming, ...topic, text: 'duplicate' } },
    )
    await t.app.whenIdle()
    expect(t.sessions).toHaveLength(1)
    expect(t.session()).toMatchObject({
      text: '/hello argument',
      toMe: true,
      messageId: '-100001:33',
      target: { id: '-100001', thread: { id: '29', rootMessageId: '-100001:29' } },
    })
    await t.session().reply('答复')
    expect(t.api.bodies('sendMessage')[0]).toMatchObject({
      text: '答复',
      chat_id: '-100001',
      reply_parameters: { message_id: 33 },
      message_thread_id: 29,
    })
    await expect(t.session().send([seg.reply('31:33'), seg.text('跨会话')])).rejects.toMatchObject({
      outcome: 'not_sent',
    })
    await t.app.stop()
    expect(t.api.aborted).toBe(1)
    const restart = await fixture({ directory: path })
    await vi.waitFor(() => expect(restart.api.bodies('getUpdates')[0]).toMatchObject({ offset: 9 }))
    expect(t.logs.join('')).not.toContain(t.token)
  })

  it('reads the largest photo from a reply with bounded streaming and preserves upload IDs', async () => {
    const t = await fixture({ hold: true })
    await t.api.push({
      update_id: 1,
      message: {
        ...incoming,
        text: '读取',
        reply_to_message: {
          ...incoming,
          message_id: 13,
          from: self,
          photo: [{ file_id: 'small' }, { file_id: 'large', file_size: 4 }],
        },
      },
    })
    const session = t.session()
    const [photo] = await session.media.list({ source: 'reply' })
    if (!photo) throw new Error('Missing media')
    expect(photo).toMatchObject({ source: 'reply', messageId: '31:13', size: 4, mediaType: 'image/jpeg' })
    await expect(session.media.read(photo, { maxBytes: 3 })).rejects.toMatchObject({ code: 'TOO_LARGE' })
    expect(t.api.bodies('test.jpg')).toHaveLength(0)
    const stream = await session.media.open(photo)
    const chunks = []
    for await (const chunk of stream.chunks) chunks.push(chunk)
    expect(Buffer.concat(chunks).toString()).toBe('data')
    expect(t.api.bodies('getFile').at(-1)).toEqual({ file_id: 'large' })
    expect((await session.media.read(photo)).data.toString()).toBe('data')
    const sent = await session.send([seg.image('large'), seg.file(Buffer.from('abc'), { name: 'hello.txt' })])
    expect(t.api.bodies('sendPhoto')[0]).toMatchObject({ photo: 'large' })
    expect(t.api.bodies('sendDocument')[0]?.document).toMatchObject({ name: 'hello.txt', size: 3 })
    await session.bot.deleteMessage(sent.messageId)
    expect(t.api.bodies('deleteMessage')[0]).toEqual({ chat_id: '31', message_id: 102 })
  })

  it('updates the original progress message and reports confirmed IDs after partial rejection', async () => {
    const t = await fixture({ hold: true })
    await t.api.push({ update_id: 1, message: { ...incoming, text: '开始' } })
    const session = t.session()
    const handle = await session.progress('准备', { sendInitial: true })
    expect(handle.mode).toBe('edit')
    expect(await handle.finish('完成')).toMatchObject({ messageId: '31:101' })
    expect(t.api.bodies('editMessageText')[0]).toMatchObject({ text: '完成', message_id: 101 })
    t.api.intercept = (method) =>
      method === 'sendPhoto' ? Response.json({ ok: false, error_code: 403, description: t.token }) : undefined
    await expect(session.send([seg.text('说明'), seg.image('file')])).rejects.toMatchObject({
      code: 'CONVERSATION_UNAVAILABLE',
      outcome: 'partial',
      confirmedMessageIds: ['31:102'],
    })
    t.api.intercept = () => Response.json({ ok: false, error_code: 429, parameters: { retry_after: 90 } })
    await expect(session.send('限流')).rejects.toMatchObject({ code: 'RATE_LIMITED', outcome: 'not_sent' })
    expect(t.logs.join('')).not.toContain(t.token)
  })

  it('scopes inline callbacks to their actor, message and topic, then removes the keyboard', async () => {
    let selected: unknown
    const plugin = definePlugin({
      name: 'tg-select',
      defaultOnNewBots: true,
      setup(ctx) {
        ctx.on('message', async (session) => {
          selected = await session.ui.select({
            title: '场次'.repeat(1200),
            options: [
              { id: '场次'.repeat(100), label: '上午', value: 9 },
              { id: 'pm', label: '下午', value: 14 },
            ],
          })
        })
      },
    })
    const t = await fixture({ plugin })
    await vi.waitFor(() => expect(t.api.pending).toHaveLength(1))
    t.app.plugins.setBotEnabled('tg-select', { platform: 'telegram', selfId: String(self.id) }, true)
    await t.api.push({ update_id: 1, message: { ...incoming, ...topic, text: '选择' } })
    await vi.waitFor(() => expect(t.api.bodies('sendMessage')).toHaveLength(1))
    const markup = z
      .object({ inline_keyboard: z.array(z.array(z.object({ callback_data: z.string().max(64) }))) })
      .parse(t.api.bodies('sendMessage')[0]?.reply_markup)
    const data = markup.inline_keyboard[0]?.[0]?.callback_data
    const callback = (id: number, actor = user, message_id = 101) => ({
      update_id: id,
      callback_query: {
        id: String(id),
        from: actor,
        data,
        message: { ...incoming, ...topic, from: self, message_id },
      },
    })
    await t.api.push(callback(2, { ...user, id: 32 }), callback(3, user, 102))
    expect(selected).toBeUndefined()
    await t.api.push(callback(4))
    await t.app.whenIdle()
    expect(selected).toMatchObject({ status: 'submitted', value: 9, actor: { userId: '31' } })
    expect(t.api.bodies('editMessageReplyMarkup')[0]).toMatchObject({
      message_id: 101,
      reply_markup: { inline_keyboard: [] },
    })
    await t.api.push(callback(5))
    expect(t.api.bodies('answerCallbackQuery').at(-1)).toMatchObject({
      callback_query_id: '5',
      text: expect.any(String),
    })
  })

  it('redacts upstream errors and stops polling on a webhook conflict', async () => {
    const api = new BotApi()
    api.intercept = (method) =>
      method === 'getUpdates'
        ? Response.json({ ok: false, error_code: 409, description: 'sensitive-response' })
        : undefined
    const t = await fixture({ api })
    await vi.waitFor(() => expect(t.logs.join('')).toContain('409'))
    expect(t.app.getBot('telegram', String(self.id))).toBeUndefined()
    expect(t.logs.join('')).not.toContain('sensitive-response')
    expect(t.logs.join('')).not.toContain(t.token)
  })

  it('expires a live cursor before Telegram can roll back IDs and isolates topic media', async () => {
    const t = await fixture({ hold: true })
    await t.api.push({
      update_id: 5000,
      message: {
        ...incoming,
        ...topic,
        text: '读取',
        reply_to_message: {
          ...incoming,
          ...topic,
          message_thread_id: 30,
          message_id: 9,
          document: { file_id: 'foreign' },
        },
      },
    })
    expect(await t.session().media.list({ source: 'reply' })).toEqual([])
    expect(t.api.bodies('getUpdates').at(-1)?.offset).toBe(5001)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 7 * 86400000)
    await t.api.push()
    expect(t.api.bodies('getUpdates').at(-1)?.offset).toBeUndefined()
    await t.api.push({ update_id: 3, message: { ...incoming, text: '新消息' } })
    expect(t.session(1).text).toBe('新消息')
  })
})
