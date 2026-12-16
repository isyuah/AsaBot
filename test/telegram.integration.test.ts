import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pino from 'pino'
import { Agent, Dispatcher1Wrapper } from 'undici'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  isTelegramNotice,
  isTelegramSession,
  TelegramAdapter,
  type TelegramNotice,
  type TelegramSession,
  type TelegramUpdateType,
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
  intercept?: (method: string) => Response | Promise<Response> | undefined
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
    allowedUpdates?: TelegramUpdateType[]
  } = {},
) {
  const api = options.api ?? new BotApi()
  const logs: string[] = []
  const token = `${self.id}:${randomUUID()}`
  const config = configSchema.parse({
    dataDir: options.directory ?? (await directory()),
    pluginLoader: { dirs: [], hotReload: false },
    connections: [
      {
        id: 'primary',
        name: 'TG',
        adapter: 'telegram-fixture',
        enabled: true,
        config: { token, allowedUpdates: options.allowedUpdates },
      },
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
  const notices: TelegramNotice[] = []
  app.events.on('notice.telegram', (event) => {
    if (isTelegramNotice(event)) notices.push(event)
  })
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
    notices,
    session(index = 0) {
      const value = sessions[index]
      if (!value) throw new Error('Missing session')
      return value
    },
  }
}

describe('Telegram Bot API', () => {
  it.each(['stop', 'conflict'])(
    'sends during an outstanding poll and releases its socket on %s',
    async (exit) => {
      vi.stubEnv('no_proxy', '127.0.0.1')
      cleanup.push(async () => {
        vi.unstubAllEnvs()
      })
      const poll = Promise.withResolvers<ServerResponse>()
      const server = createServer((req, res) => {
        req.resume()
        if (req.url === '/getUpdates') poll.resolve(res)
        else res.end(JSON.stringify({ ok: true, result: { message_id: 42 } }))
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      // A shared single connection reproduces the queue without relying on a specific Node HTTP/2 version.
      const shared = new Dispatcher1Wrapper(new Agent({ connections: 1 }))
      cleanup.push(async () => {
        await shared.destroy()
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Missing test address')
      const api = new BotApi()
      vi.spyOn(api, 'request').mockImplementation(async (input, init) => {
        const method = String(input).split('/').at(-1)
        if (method === 'getMe') return answer(self)
        const options = { dispatcher: shared, ...init }
        return fetch(`http://127.0.0.1:${address.port}/${method}`, options)
      })
      const t = await fixture({ api })
      const pending = await poll.promise
      const socket = pending.socket
      const bot = t.app.getBot('telegram', String(self.id))
      if (!bot) throw new Error('Missing Telegram bot')
      await expect(bot.sendPrivate('31', 'hello')).resolves.toMatchObject({ messageId: '31:42' })
      if (exit === 'stop') await t.app.stop()
      else pending.end(JSON.stringify({ ok: false, error_code: 409 }))
      await vi.waitFor(() => expect(socket?.destroyed).toBe(true))
    },
  )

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
    expect(t.notices).toMatchObject([
      {
        name: 'notice.telegram.edited_channel_post',
        messageId: '-100099:33',
        groupId: '-100099',
        userId: '-100099',
      },
    ])
  })

  it('subscribes to and dispatches the Bot API 10.5 update families with their actor and chat scopes', async () => {
    const t = await fixture()
    const chat = { ...group, type: 'channel' }
    const base = { chat: group, date: incoming.date, from: user }
    const membership = {
      ...base,
      old_chat_member: { status: 'left', user },
      new_chat_member: { status: 'member', user },
    }
    const query = { id: 'id', from: user }
    const source = { source: 'premium', user }
    const frames: Record<TelegramUpdateType, unknown> = {
      message: { ...incoming, text: '普通消息' },
      channel_post: { ...incoming, chat, text: '新帖' },
      edited_message: { ...incoming, ...topic, edit_date: incoming.date + 1, text: '/start' },
      edited_channel_post: { ...incoming, chat, text: '/start' },
      business_connection: {
        id: 'business',
        user,
        date: incoming.date,
        user_chat_id: user.id,
        is_enabled: true,
      },
      business_message: { ...incoming, business_connection_id: 'business', text: '问候' },
      edited_business_message: { ...incoming, business_connection_id: 'business', text: '改好' },
      deleted_business_messages: { business_connection_id: 'business', chat: privateChat, message_ids: [33] },
      guest_message: { ...incoming, guest_query_id: 'guest', text: 'guest' },
      message_reaction: {
        chat: group,
        user,
        date: incoming.date,
        message_id: 5,
        old_reaction: [{ type: 'emoji', emoji: '👍' }],
        new_reaction: [],
      },
      message_reaction_count: {
        chat,
        date: incoming.date,
        message_id: 6,
        reactions: [{ type: { type: 'paid' }, total_count: 2 }],
      },
      inline_query: { ...query, query: 'search', offset: '' },
      chosen_inline_result: { from: user, result_id: 'r', query: 'search' },
      callback_query: { ...query, inline_message_id: 'msg', data: 'custom' },
      widget_query: { ...query, chat: group, message_id: 22, data: 'widget' },
      shared_widget_query: { ...query, data: 'shared', widget_id: 'w' },
      shipping_query: { ...query, invoice_payload: 'invoice', shipping_address: {} },
      pre_checkout_query: { ...query, invoice_payload: 'invoice', currency: 'XTR', total_amount: 12 },
      purchased_paid_media: { from: user, paid_media_payload: 'media' },
      poll: {
        id: 'p',
        question: '?',
        options: [{ text: 'yes', voter_count: 1 }],
        total_voter_count: 1,
        is_anonymous: false,
        is_closed: true,
        type: 'regular',
        allows_multiple_answers: false,
      },
      poll_answer: { poll_id: 'p', voter_chat: chat, option_ids: [] },
      my_chat_member: { ...membership, chat: privateChat },
      chat_member: membership,
      chat_join_request: { ...base, user_chat_id: user.id, bio: '加入' },
      chat_boost: { chat, boost: { boost_id: 'boost', add_date: 1, expiration_date: 2, source } },
      removed_chat_boost: { chat, boost_id: 'boost', remove_date: 2, source },
      managed_bot: { user, bot: self },
      subscription: { user, invoice_payload: 'invoice', state: 'active' },
      stopped_message_generation: { chat: privateChat, draft_id: 1 },
    }
    await t.api.push(
      ...Object.entries(frames).map(([type, payload], index) => ({ update_id: index + 1, [type]: payload })),
    )
    await t.app.whenIdle()
    expect(t.api.bodies('getUpdates')[0]?.allowed_updates).toEqual(
      expect.arrayContaining(Object.keys(frames)),
    )
    expect(t.sessions.map((item) => item.text)).toEqual(['普通消息', '新帖'])
    expect(t.notices.map((item) => item.platformType).sort()).toEqual(
      Object.keys(frames)
        .filter((type) => !['message', 'channel_post'].includes(type))
        .sort(),
    )
    expect(t.notices.find((item) => item.platformType === 'edited_message')).toMatchObject({
      time: (incoming.date + 1) * 1000,
      thread: { id: '29' },
      messageId: '-100001:33',
    })
    expect(t.notices.find((item) => item.platformType === 'message_reaction')).toMatchObject({
      userId: '31',
      groupId: String(group.id),
      messageId: '-100001:5',
      raw: { new_reaction: [] },
    })
    expect(t.notices.find((item) => item.platformType === 'poll_answer')).toMatchObject({
      userId: String(group.id),
      raw: { option_ids: [] },
    })
    expect(t.api.bodies('answerCallbackQuery')).toEqual([])
  })

  it('filters queued updates after a subscription change and skips malformed payloads without blocking the cursor', async () => {
    const t = await fixture({ allowedUpdates: ['inline_query', 'callback_query'] })
    await t.api.push(
      { update_id: 5, message: { ...incoming, text: '/help' } },
      { update_id: 6, inline_query: { query: t.token } },
      {
        update_id: 7,
        callback_query: {
          id: 'c',
          message: { ...incoming, ...topic, from: self },
          from: user,
          data: 'external',
        },
      },
    )
    await t.app.whenIdle()
    expect(t.api.bodies('getUpdates').at(-1)).toMatchObject({
      offset: 8,
      allowed_updates: ['inline_query', 'callback_query'],
    })
    expect(t.sessions).toEqual([])
    expect(t.notices).toMatchObject([
      { platformType: 'callback_query', userId: '31', groupId: String(group.id), thread: { id: '29' } },
    ])
    expect(t.logs.join('')).not.toContain(t.token)
  })

  it('deduplicates membership service messages, tracks restricted members and answers both join request modes', async () => {
    const t = await fixture()
    const changes: unknown[] = []
    t.app.events.on('notice.member', (event) => {
      changes.push(event)
    })
    t.app.events.on('request.group.join', async (event) => {
      if (event.comment === 'accept') await event.approve()
      else await event.reject()
    })
    const base = { date: incoming.date, chat: group, from: { ...user, id: 99 } }
    const member = { user, status: 'member' }
    const restricted = {
      ...member,
      status: 'restricted',
      is_member: true,
      can_send_messages: false,
      until_date: incoming.date + 60,
    }
    const admin = { ...member, status: 'administrator' }
    const change = (update_id: number, old_chat_member: unknown, new_chat_member: unknown) => ({
      update_id,
      chat_member: { ...base, old_chat_member, new_chat_member },
    })
    await t.api.push(
      { update_id: 1, message: { ...incoming, ...base, new_chat_members: [user] } },
      change(2, { user, status: 'left' }, member),
      change(3, member, restricted),
      change(4, restricted, admin),
      change(5, admin, { ...restricted, is_member: false }),
      { update_id: 6, message: { ...incoming, ...base, left_chat_member: user } },
      { update_id: 7, chat_join_request: { ...base, from: user, bio: 'accept' } },
      { update_id: 8, chat_join_request: { ...base, from: user, query_id: 'q' } },
    )
    await t.app.whenIdle()
    expect(changes).toMatchObject([
      { name: 'notice.member.join', userId: '31', operatorId: '99', joinType: 'invite' },
      { name: 'notice.member.mute', duration: 60000 },
      { name: 'notice.member.role', role: 'admin' },
      { name: 'notice.member.unmute' },
      { name: 'notice.member.leave', reason: 'kick' },
    ])
    expect(t.api.bodies('approveChatJoinRequest')).toEqual([{ chat_id: group.id, user_id: user.id }])
    expect(t.api.bodies('answerChatJoinRequestQuery')).toEqual([
      { chat_join_request_query_id: 'q', result: 'decline' },
    ])
  })

  it('uses bounded restrictions, reversible removal, member tags and multipart platform calls', async () => {
    const t = await fixture()
    await t.api.push({ update_id: 1, message: { ...incoming, text: '管理' } })
    const bot = t.session().bot
    const id = String(group.id)
    await expect(bot.muteMember(id, '31', 20000)).rejects.toThrow(RangeError)
    await expect(bot.muteMember(id, '31', 367 * 86400000)).rejects.toThrow(RangeError)
    await bot.muteMember(id, '31', 60000)
    await bot.muteMember(id, '31', 0)
    expect(t.api.bodies('restrictChatMember')).toMatchObject([
      {
        chat_id: id,
        user_id: 31,
        permissions: { can_send_messages: false, can_send_photos: false },
        until_date: expect.any(Number),
      },
      { permissions: { can_send_messages: true, can_send_photos: true }, until_date: 0 },
    ])
    await bot.kickMember(id, '31')
    await bot.kickMember(id, '31', { rejectRequest: true })
    expect(t.api.bodies('unbanChatMember')).toEqual([{ chat_id: id, user_id: 31 }])
    expect(t.api.bodies('banChatMember')).toEqual([{ chat_id: id, user_id: 31 }])
    await bot.setMemberCard(id, '31', '维护者')
    expect(t.api.bodies('setChatMemberTag')).toEqual([{ chat_id: id, user_id: 31, tag: '维护者' }])
    const form = new FormData()
    form.set('photo', new Blob(['abc']), 'photo.jpg')
    await bot.call('setChatPhoto', form)
    expect(t.api.bodies('setChatPhoto')[0]?.photo).toMatchObject({ name: 'photo.jpg', size: 3 })
    await expect(bot.call('setWebhook', form)).rejects.toThrow()
  })

  it('routes channel direct messages back to their topic and preserves live photo media', async () => {
    const t = await fixture({ hold: true })
    const chat = { ...group, is_direct_messages: true }
    const photo = [{ file_id: 'still' }]
    await t.api.push({
      update_id: 1,
      message: {
        ...incoming,
        chat,
        direct_messages_topic: { topic_id: 89, user },
        live_photo: { file_id: 'movie', photo },
        photo,
      },
    })
    const session = t.session()
    expect((await session.media.list()).map((media) => media.kind)).toEqual(['image', 'video'])
    await session.reply('已收')
    expect(t.api.bodies('sendMessage')[0]).toMatchObject({
      chat_id: String(group.id),
      direct_messages_topic_id: 89,
      reply_parameters: { message_id: 33 },
    })
    const video = session.message.find((item) => item.type === 'video')
    if (!video) throw new Error('Missing live photo')
    await session.send(video)
    expect(t.api.bodies('sendLivePhoto')[0]).toMatchObject({
      direct_messages_topic_id: 89,
      live_photo: 'movie',
      photo: 'still',
    })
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

  it('accepts a fast confirmation while sendMessage is in flight and validates the final message ID', async () => {
    const plugin = definePlugin({
      name: 'tg-confirm',
      setup(ctx) {
        ctx.command('confirm').action(async ({ session }) => {
          const result = await session.ui.confirm({ title: '确认' })
          return result.status === 'submitted' ? String(result.value) : result.status
        })
      },
    })
    const t = await fixture({ plugin })
    await vi.waitFor(() => expect(t.api.pending).toHaveLength(1))
    t.app.plugins.setBotEnabled(plugin.name, { platform: 'telegram', selfId: String(self.id) }, true)
    const sent = Promise.withResolvers<Response>()
    t.api.intercept = (method) => (method === 'sendMessage' ? sent.promise : undefined)
    await t.api.push({ update_id: 1, message: { ...incoming, ...topic, text: '/confirm' } })
    const markup = z
      .object({ inline_keyboard: z.array(z.array(z.object({ callback_data: z.string() }))) })
      .parse(t.api.bodies('sendMessage')[0]?.reply_markup)
    const click = (id: number, message_id: number, button: number, thread?: number) => ({
      update_id: id,
      callback_query: {
        id: String(id),
        from: user,
        data: markup.inline_keyboard[0]?.[button]?.callback_data,
        message: {
          ...incoming,
          chat: group,
          from: self,
          message_id,
          is_topic_message: !!thread,
          message_thread_id: thread,
        },
      },
    })
    await t.api.push(click(2, 999, 1, 29), click(3, 101, 1, 30), click(4, 101, 0))
    t.api.intercept = undefined
    sent.resolve(answer({ message_id: 101 }))
    await vi.waitFor(() =>
      expect(t.api.bodies('sendMessage')[1]).toMatchObject({ text: 'true', message_thread_id: 29 }),
    )
    expect(t.api.bodies('answerCallbackQuery').at(-1)).toEqual({ callback_query_id: '4' })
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
