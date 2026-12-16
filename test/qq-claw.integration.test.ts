import { createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pino from 'pino'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import { QQClient } from '../src/adapters/qq-claw/client.ts'
import {
  isQQClawNotice,
  isQQClawSession,
  QQClawAdapter,
  type QQClawNotice,
  type QQClawSession,
  qqClawDefinition,
  qqClawSchema,
} from '../src/adapters/qq-claw/index.ts'
import { configSchema } from '../src/core/config/schema.ts'
import { createApp, definePlugin, seg } from '../src/index.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const clean of cleanup.splice(0).reverse()) await clean()
})
const base = { appId: '10001', appSecret: randomUUID() }
const me = { id: '9001', username: 'Asa', bot: true }
const dm = {
  id: 'hello',
  author: { user_openid: 'alice', username: 'Alice' },
  timestamp: new Date().toISOString(),
  content: 'hello',
  message_scene: { ext: ['msg_idx=REFIDX_A=', 'auth_token=private'] },
}
const object = z.record(z.string(), z.unknown())
const token = () => Response.json({ access_token: randomUUID(), expires_in: '7200' })
class Api {
  readonly calls: { path: string; method: string; body: Record<string, unknown> }[] = []
  handle?: (path: string) => Response | Promise<Response> | undefined
  request: typeof fetch = async (input, options) => {
    const path = new URL(String(input)).pathname
    if (path === '/app/getAppAccessToken') return token()
    if (path === '/gateway') return Response.json({ url: 'wss://api.bot.qq.com/websocket' })
    if (path === '/users/@me') return Response.json(me)
    const body = object.parse(JSON.parse(String(options?.body ?? '{}')))
    this.calls.push({ method: options?.method ?? 'GET', path, body })
    const result = this.handle?.(path)
    if (result) return result
    if (options?.method !== 'POST') return new Response(null, { status: 204 })
    if (path.endsWith('/files')) return Response.json({ file_info: 'uploaded' })
    return Response.json({
      id: body.stream_msg_id ?? `sent-${this.calls.length}`,
      ext_info: { ref_idx: `REFIDX_${this.calls.length}` },
    })
  }
}
async function fixture(
  options: { plugin?: ReturnType<typeof definePlugin>; webhook?: number; hold?: boolean } = {},
) {
  const api = new Api()
  const sockets: WebSocket[] = []
  const login: Record<string, unknown>[] = []
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  if (typeof address === 'string' || !address) throw new Error('Missing WebSocket address')
  cleanup.push(async () => {
    for (const socket of sockets) socket.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  server.on('connection', (socket) => {
    sockets.push(socket)
    socket.on('message', (data) => {
      const packet = object.parse(JSON.parse(data.toString()))
      if (packet.op === 1) return socket.send(JSON.stringify({ op: 11 }))
      login.push(packet)
      if (packet.op === 2)
        socket.send(JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 'session', user: me } }))
      if (packet.op === 6) socket.send(JSON.stringify({ op: 0, s: 10, t: 'RESUMED', d: {} }))
    })
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 10000 } }))
  })
  const dataDir = await mkdtemp(join(tmpdir(), 'asa-qq-test-'))
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }))
  const config = options.webhook ? { ...base, transport: 'webhook', webhookPort: options.webhook } : base
  const app = createApp(
    configSchema.parse({
      dataDir,
      pluginLoader: { dirs: [], hotReload: false },
      connections: [{ id: 'test', adapter: 'fixture', enabled: true, name: 'QQ', config }],
    }),
    {
      logger: pino({ level: 'silent' }),
      adapters: [
        {
          source: 'test',
          definition: {
            ...qqClawDefinition,
            id: 'fixture',
            create: (value, host) =>
              new QQClawAdapter(qqClawSchema.parse(value), host, {
                request: api.request,
                openSocket: () => new WebSocket(`ws://127.0.0.1:${address.port}`),
              }),
          },
        },
      ],
    },
  )
  const sessions: QQClawSession[] = []
  const notices: QQClawNotice[] = []
  const release = Promise.withResolvers<void>()
  app.events.on('message', async (session) => {
    if (isQQClawSession(session)) sessions.push(session)
    if (options.hold) await release.promise
  })
  app.events.on('notice.qq_claw', (event) => {
    if (isQQClawNotice(event)) notices.push(event)
  })
  if (options.plugin) app.plugins.register(options.plugin)
  cleanup.push(async () => {
    release.resolve()
    await app.stop()
  })
  await app.start()
  await vi.waitFor(() => expect(app.connections.list()[0]?.state).toBe('online'))
  if (options.plugin)
    app.plugins.setBotEnabled(options.plugin.name, { platform: 'qq_claw', selfId: base.appId }, true)
  const bot = app.getBot('qq_claw', base.appId)
  if (!bot) throw new Error('Missing QQ bot')
  let s = 1
  function push(t: string, d: unknown, id: string = randomUUID()) {
    sockets.at(-1)?.send(JSON.stringify({ op: 0, s: ++s, id, t, d }))
  }
  function session(index = 0) {
    const item = sessions[index]
    if (!item) throw new Error('Missing QQ session')
    return item
  }
  return { api, login, sockets, app, bot, push, session, sessions, notices }
}

describe('QQ Claw', () => {
  it('keeps concurrent replies, quote indices and proactive sends distinct', async () => {
    const t = await fixture()
    t.push('C2C_MESSAGE_CREATE', dm)
    t.push('C2C_MESSAGE_CREATE', dm)
    t.push('C2C_MESSAGE_CREATE', { ...dm, id: 'second', message_scene: { ext: ['msg_idx=REFIDX_B='] } })
    await vi.waitFor(() => expect(t.sessions).toHaveLength(2))
    expect(t.session().raw.message_scene?.ext).toEqual(['msg_idx=REFIDX_A='])
    expect(t.session().target).toMatchObject({
      type: 'private',
      id: 'alice',
      platform: 'qq_claw',
      selfId: base.appId,
    })
    const sent = await t.session(1).reply('two')
    await t.session().reply('one')
    await t.session().send([seg.markdown('**ok**'), seg.button('链接', { link: 'https://example.org' })])
    await t.bot.sendPrivate('alice', 'scheduled')
    const bodies = t.api.calls.map((item) => item.body)
    expect(bodies[0]).toMatchObject({ msg_id: 'second', message_reference: { message_id: 'REFIDX_B=' } })
    expect(bodies[1]).toMatchObject({ msg_id: 'hello', message_reference: { message_id: 'REFIDX_A=' } })
    expect(bodies[2]).toMatchObject({
      msg_id: 'hello',
      msg_type: 2,
      markdown: { content: '**ok**' },
      keyboard: expect.any(Object),
    })
    expect(bodies[2]?.msg_seq).not.toBe(bodies[1]?.msg_seq)
    expect(bodies[3]).toEqual({ content: 'scheduled', msg_type: 0 })
    await t.bot.deleteMessage(sent.messageId)
    expect(t.api.calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/v2/users/alice/messages/sent-1' })
  })
  it('routes groups and guilds, preserves quoted media and partial failures', async () => {
    const t = await fixture({ hold: true })
    const group = {
      ...dm,
      group_openid: 'team',
      author: { member_openid: 'alice', member_role: 'admin' },
      content: 'hi <@bob>',
      message_type: 103,
      msg_elements: [
        {
          msg_idx: 'REFIDX_orig',
          attachments: [{ url: 'https://example.org/photo.jpg', content_type: 'image/jpeg' }],
        },
      ],
    }
    t.push('GROUP_AT_MESSAGE_CREATE', group)
    t.push('GROUP_MESSAGE_CREATE', { ...group, id: 'another', content: 'hello' })
    t.push('AT_MESSAGE_CREATE', {
      id: 'ch',
      guild_id: 'guild',
      channel_id: 'room',
      author: { id: 'alice' },
      timestamp: dm.timestamp,
      content: '<@!9001> /helpme',
    })
    t.push('DIRECT_MESSAGE_CREATE', {
      id: 'ch',
      guild_id: 'conv',
      author: { id: 'alice' },
      timestamp: dm.timestamp,
      content: 'hi',
    })
    await vi.waitFor(() => expect(t.sessions).toHaveLength(4))
    expect(t.session()).toMatchObject({ groupId: 'team', toMe: true, text: 'hi ', sender: { role: 'admin' } })
    expect(t.session(1).toMe).toBe(false)
    expect(await t.session().media.list({ source: 'reply' })).toMatchObject([{ kind: 'image' }])
    await t.session(2).reply('channel')
    await t.session(3).reply('dm')
    expect(t.api.calls.map((item) => item.path)).toEqual(['/channels/room/messages', '/dms/conv/messages'])
    await t.session().reply('ok', { at: true })
    expect(t.api.calls.at(-1)?.body).toMatchObject({
      msg_type: 2,
      markdown: { content: '<qqbot-at-user id="alice" />ok' },
    })
    t.api.handle = () => (t.api.calls.length === 6 ? Response.json({ err_code: 40034128 }) : undefined)
    await expect(t.session().send([seg.text('first'), seg.file(Buffer.from('hello'))])).rejects.toMatchObject(
      { code: 'RATE_LIMITED', outcome: 'partial', confirmedMessageIds: ['group:team:sent-4'] },
    )
    await t.session().replyPrivate?.('details')
    expect(t.api.calls.at(-1)).toMatchObject({
      path: '/v2/users/alice/messages',
      body: { msg_id: 'hello', content: 'details' },
    })
  })
  it('streams ordered snapshots with one reply sequence and cleans up cancelled streams', async () => {
    const t = await fixture({ hold: true })
    t.push('C2C_MESSAGE_CREATE', dm)
    await vi.waitFor(() => expect(t.sessions.length).toBe(1))
    const progress = await t.session().progress()
    expect(progress.mode).toBe('stream')
    await progress.append('a')
    await progress.append('b')
    await progress.finish('abc')
    const frames = t.api.calls.map((item) => item.body)
    expect(frames).toMatchObject([
      { msg_id: 'hello', index: 0, content_raw: 'a', input_state: 1 },
      { index: 1, content_raw: 'ab', stream_msg_id: 'sent-1', input_state: 1 },
      { index: 2, content_raw: 'abc', stream_msg_id: 'sent-1', input_state: 10 },
    ])
    expect(new Set(frames.map((item) => item.msg_seq)).size).toBe(1)
    const cancel = await t.session().progress('test', { sendInitial: true })
    await cancel.cancel()
    expect(t.api.calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/v2/users/alice/messages/sent-4' })
    const change = await t.session().progress('查询中')
    await change.finish('结果')
    expect(t.api.calls.slice(-2)).toMatchObject([
      { method: 'DELETE', path: '/v2/users/alice/messages/sent-6' },
      { body: { input_state: 10, index: 0, content_raw: '结果' } },
    ])
  })
  it('acknowledges native clicks once and scopes input to actor and message', async () => {
    const plugin = definePlugin({
      name: 'qq-check',
      setup(ctx) {
        ctx.command('confirm').action(async ({ session }) => {
          const result = await session.ui.confirm({ title: '确认' })
          return result.status === 'submitted' ? String(result.value) : result.status
        })
      },
    })
    const t = await fixture({ plugin })
    t.push('C2C_MESSAGE_CREATE', { ...dm, content: '/confirm' })
    await vi.waitFor(() => expect(t.api.calls[0]?.body.keyboard).toBeDefined())
    const keyboard = z
      .object({
        content: z.object({
          rows: z.array(z.object({ buttons: z.array(z.object({ action: z.object({ data: z.string() }) })) })),
        }),
      })
      .parse(t.api.calls[0]?.body.keyboard)
    const click = (id: string, user_openid: string, index: number) => ({
      id,
      type: 11,
      user_openid,
      data: { resolved: { button_data: keyboard.content.rows[0]?.buttons[index]?.action.data } },
    })
    t.push('INTERACTION_CREATE', click('wrong', 'bob', 1))
    t.push('INTERACTION_CREATE', click('right', 'alice', 0))
    t.push('INTERACTION_CREATE', click('right', 'alice', 0))
    await vi.waitFor(() =>
      expect(t.api.calls.filter((item) => item.method === 'POST').at(-1)?.body.content).toBe('true'),
    )
    expect(t.api.calls.filter((item) => item.method === 'PUT').map((item) => item.path)).toEqual([
      '/interactions/wrong',
      '/interactions/right',
    ])
    t.push('INTERACTION_CREATE', click('late', 'alice', 1))
    await vi.waitFor(() =>
      expect(t.api.calls.at(-1)).toMatchObject({ path: '/interactions/late', body: { code: 3 } }),
    )
  })

  it('uses the bot state for self permissions and distinguishes event replies from wakeups', async () => {
    const plugin = definePlugin({
      name: 'qq-events',
      setup(ctx) {
        ctx.on('notice.qq_claw.friend_add', async (event) => {
          if (event.userId) await event.bot.sendPrivate(event.userId, seg.text('欢迎', ['bold']))
        })
      },
    })
    const t = await fixture({ plugin })
    t.api.handle = (path) =>
      path.endsWith('/bot_state')
        ? Response.json({
            member_openid: 'member',
            member_role: 'admin',
            allow_proactive_msg: false,
            recv_msg_setting: 'only_mention',
            admin_permissions: [{ permission: 'at_all_members', group_authorized: false }],
          })
        : undefined
    await expect(t.bot.getGroupMember('team', t.bot.selfId)).resolves.toMatchObject({
      role: 'admin',
      userId: t.bot.selfId,
      allow_proactive_msg: false,
    })
    t.push('FRIEND_ADD', { openid: 'alice', timestamp: 1 }, 'outer-id')
    await vi.waitFor(() =>
      expect(t.api.calls[1]?.body).toMatchObject({
        event_id: 'outer-id',
        msg_type: 2,
        markdown: { content: '**欢迎**' },
      }),
    )
    expect(t.api.calls[1]?.body).not.toHaveProperty('msg_id')
    await t.bot.sendPrivate('alice', { type: 'qq_claw:wakeup', data: { text: 'hi' } })
    expect(t.api.calls[2]?.body).toEqual({ msg_type: 0, content: 'hi', is_wakeup: true })
  })

  it('resumes from the last event and deduplicates replays', async () => {
    const t = await fixture()
    t.push('FRIEND_ADD', { openid: 'alice', timestamp: 1 }, 'event')
    await vi.waitFor(() =>
      expect(t.notices[0]).toMatchObject({ platformType: 'FRIEND_ADD', userId: 'alice', eventId: 'event' }),
    )
    expect(t.login[0]).toMatchObject({ op: 2, d: { intents: (1 << 25) | (1 << 26) } })
    t.sockets[0]?.send(JSON.stringify({ op: 7 }))
    await vi.waitFor(
      () => expect(t.login[1]).toMatchObject({ op: 6, d: { session_id: 'session', seq: 2 } }),
      { timeout: 3500 },
    )
    t.push('FRIEND_ADD', { openid: 'alice', timestamp: 1 }, 'event')
    t.push('C2C_MSG_REJECT', { openid: 'alice' }, 'other')
    await vi.waitFor(() =>
      expect(t.notices.map((item) => item.platformType)).toEqual(['FRIEND_ADD', 'C2C_MSG_REJECT']),
    )
  })
  it('rejects invalid Webhook signatures and dispatches authenticated messages once', async () => {
    const portServer = createServer().listen(0, '127.0.0.1')
    await once(portServer, 'listening')
    const address = portServer.address()
    if (!address || typeof address === 'string') throw new Error('Missing address')
    await new Promise<void>((resolve) => portServer.close(() => resolve()))
    const t = await fixture({ webhook: address.port })
    const key = createPrivateKey({
      key: Buffer.concat([
        Buffer.from('302e020100300506032b657004220420', 'hex'),
        Buffer.from(base.appSecret.slice(0, 32)),
      ]),
      format: 'der',
      type: 'pkcs8',
    })
    const timestamp = String(Math.floor(Date.now() / 1000))
    const post = (body: string, signature = '') =>
      fetch(`http://127.0.0.1:${address.port}/qq-claw`, {
        method: 'POST',
        body,
        headers: {
          'x-bot-appid': base.appId,
          'x-signature-timestamp': timestamp,
          'x-signature-ed25519': signature,
        },
      })
    const check = await post(JSON.stringify({ op: 13, d: { plain_token: 'check', event_ts: timestamp } }))
    const proof = z.object({ signature: z.string() }).parse(await check.json())
    expect(
      verify(
        null,
        Buffer.from(`${timestamp}check`),
        createPublicKey(key),
        Buffer.from(proof.signature, 'hex'),
      ),
    ).toBe(true)
    const body = JSON.stringify({ op: 0, t: 'C2C_MESSAGE_CREATE', d: dm })
    const signature = sign(null, Buffer.from(timestamp + body), key).toString('hex')
    expect((await post(body.replace('alice', 'bob'), signature)).status).toBe(401)
    for (let i = 0; i < 2; i++) expect(await (await post(body, signature)).json()).toEqual({ op: 12, d: 0 })
    await t.app.whenIdle()
    expect(t.sessions.map((item) => item.userId)).toEqual(['alice'])
  })
  it('shares concurrent token refresh and never retries an ambiguous send', async () => {
    let auth = 0
    let sends = 0
    const client = new QQClient(qqClawSchema.parse(base), new AbortController().signal, async (url) => {
      if (String(url).endsWith('getAppAccessToken')) {
        auth++
        return token()
      }
      if (++sends <= 2) return Response.json({ code: 401 }, { status: 401 })
      if (sends > 4) throw new Error(base.appSecret)
      return Response.json({ ok: true })
    })
    await Promise.all([client.request('GET', '/gateway'), client.request('GET', '/users/@me')])
    expect(auth).toBe(2)
    await expect(client.request('POST', '/v2/users/alice/messages', {})).rejects.toThrow('QQ 接口请求失败')
    expect(sends).toBe(5)
  })
})
