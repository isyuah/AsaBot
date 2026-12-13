import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  type App,
  type Bot,
  type ConnectionConfig,
  configSchema,
  createApp,
  MediaError,
  seg,
  supports,
  z,
} from '@asabot/core'
import plugin from './index.ts'

interface Destination {
  platform: 'telegram' | 'discord'
  selfId: string
  groupId: string
}

const groups: Destination[] = []
const connections: ConnectionConfig[] = []

function required(name: string) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`缺少 ${name}`)
  return value
}

async function telegram(token: string) {
  const selfId = required('TELEGRAM_BOT_ID')
  const oldId = required('TELEGRAM_GROUP_ID')
  async function request(method: string, params: Record<string, unknown>) {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    })
    return z
      .object({
        ok: z.boolean(),
        result: z.unknown().optional(),
        parameters: z.object({ migrate_to_chat_id: z.int().optional() }).optional(),
      })
      .parse(await response.json())
  }
  const me = await request('getMe', {})
  if (!me.ok || String(z.object({ id: z.int() }).parse(me.result).id) !== selfId)
    throw new Error('Telegram 账号不匹配')
  const info = await request('getChat', { chat_id: oldId })
  let migrated = info.parameters?.migrate_to_chat_id
  const chat = z.object({
    id: z.int(),
    type: z.enum(['group', 'supergroup']),
    is_forum: z.boolean().optional(),
  })
  if (!migrated && (!info.ok || chat.parse(info.result).type === 'group')) {
    // Read the pending migration pair without acknowledging or dropping updates.
    const updates = await request('getUpdates', { timeout: 0 })
    const migration = z.object({
      message: z
        .object({
          chat: z.object({ id: z.int() }),
          migrate_from_chat_id: z.int().optional(),
          migrate_to_chat_id: z.int().optional(),
        })
        .optional(),
    })
    for (const { message } of z.array(migration).parse(updates.result)) {
      if (!message) continue
      if (String(message.chat.id) === oldId && message.migrate_to_chat_id)
        migrated = message.migrate_to_chat_id
      if (String(message.migrate_from_chat_id) === oldId) migrated = message.chat.id
    }
  }
  const groupId = migrated ? String(migrated) : oldId
  const current = migrated ? await request('getChat', { chat_id: groupId }) : info
  if (!current.ok) throw new Error('Telegram 群不可用，请核对 TELEGRAM_GROUP_ID')
  const target = chat.parse(current.result)
  if (String(target.id) !== groupId) throw new Error('Telegram 群 ID 不匹配')
  const membership = await request('getChatMember', { chat_id: groupId, user_id: Number(selfId) })
  const rights = z
    .object({
      status: z.enum(['member', 'administrator', 'creator']),
      can_manage_topics: z.boolean().optional(),
      can_restrict_members: z.boolean().optional(),
    })
    .parse(membership.result)
  console.log(
    'Telegram 群',
    groupId,
    '话题',
    !!target.is_forum,
    '角色',
    rights.status,
    '管理话题',
    !!rights.can_manage_topics,
    '限制成员',
    !!rights.can_restrict_members,
  )
  groups.push({ platform: 'telegram', selfId, groupId })
  connections.push({
    id: 'check-tg',
    adapter: 'telegram',
    name: 'Telegram 验收',
    enabled: true,
    config: { token },
  })
}

async function discord(token: string) {
  const selfId = required('DISCORD_BOT_ID')
  const guildId = z
    .string()
    .regex(/^\d{1,20}$/)
    .parse(required('DISCORD_GUILD_ID'))
  async function request(path: string) {
    const response = await fetch(`https://discord.com/api/v10${path}`, {
      headers: { Authorization: `Bot ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    })
    if (!response.ok) throw new Error(`Discord HTTP ${response.status}`)
    return response.json()
  }
  const me = z.object({ id: z.string(), bot: z.literal(true) }).parse(await request('/users/@me'))
  if (me.id !== selfId) throw new Error('Discord 账号不匹配')
  const channels = z
    .array(
      z.object({ id: z.string(), guild_id: z.string(), type: z.number(), position: z.number().optional() }),
    )
    .parse(await request(`/guilds/${guildId}/channels`))
  const selected = process.env.DISCORD_CHANNEL_ID?.trim()
  const channel = channels
    .filter((c) => c.type === 0 && c.guild_id === guildId && (!selected || c.id === selected))
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))[0]
  if (!channel) throw new Error('Discord 测试服务器缺少可用文字频道')
  const { flags } = z.object({ flags: z.int() }).parse(await request('/applications/@me'))
  const guildMembers = Boolean(flags & ((1 << 14) | (1 << 15)))
  const messageContent = Boolean(flags & ((1 << 18) | (1 << 19)))
  console.log(`Discord https://discord.com/channels/${guildId}/${channel.id}`, {
    guildMembers,
    messageContent,
  })
  groups.push({ platform: 'discord', selfId, groupId: channel.id })
  connections.push({
    id: 'check-dc',
    adapter: 'discord',
    name: 'Discord 验收',
    enabled: true,
    config: { token, guildMembers, messageContent, commandGuildId: guildId },
  })
}

async function attachment(app: App, bot: Bot, groupId: string) {
  const name = `asabot-${randomUUID()}.txt`
  const bytes = Buffer.from(name)
  const deadline = AbortSignal.timeout(45000)
  const received = Promise.withResolvers<{ id: string; failure?: string }>()
  const off = app.events.on('message', async (session) => {
    if (session.bot !== bot || session.userId !== bot.selfId || session.groupId !== groupId) return
    let stage = '定位附件'
    try {
      const ref = (await session.media.list()).find((item) => item.name === name)
      if (!ref) return
      const options = { maxBytes: 4096, signal: deadline }
      stage = '整包读取'
      const result = await session.media.read(ref, options)
      stage = '流式读取'
      const stream = await session.media.open(ref, options)
      const chunks: Uint8Array[] = []
      try {
        for await (const chunk of stream.chunks) chunks.push(chunk)
      } finally {
        await stream.close()
      }
      const matched = bytes.equals(result.data) && bytes.equals(Buffer.concat(chunks))
      received.resolve({ id: session.messageId, failure: matched ? undefined : '字节不一致' })
    } catch (error) {
      const code = error instanceof MediaError ? error.code : '读取异常'
      received.resolve({ id: session.messageId, failure: `${stage} ${code}` })
    }
  })
  const timeout = () => received.resolve({ id: '', failure: '等待附件回读超时' })
  deadline.addEventListener('abort', timeout, { once: true })
  try {
    const sent = await bot.sendGroup(groupId, seg.file(bytes, { name }))
    try {
      const result = await received.promise
      if (result.failure || result.id !== sent.messageId) {
        console.error('FAIL Discord', result.failure ?? '消息 ID 不匹配')
        return
      }
      console.log('PASS Discord 原始附件与两次下载逐字节一致', bytes.length)
    } finally {
      await bot.deleteMessage(sent.messageId)
      console.log('Discord 测试附件已删除')
    }
  } finally {
    deadline.removeEventListener('abort', timeout)
    off()
  }
}

async function main() {
  for (const [name, setup] of [
    ['TELEGRAM', telegram],
    ['DISCORD', discord],
  ] as const) {
    const token = process.env[`${name}_BOT_TOKEN`]?.trim()
    if (!token) continue
    try {
      await setup(token)
    } catch (error) {
      const message =
        error instanceof Error && /^(Telegram |Discord |缺少 [A-Z_]+$)/.test(error.message)
          ? error.message
          : '请检查账号、群 ID 和网络'
      console.error(name, '预检失败', message)
    }
  }
  if (!groups.length) {
    console.error('没有通过预检的测试连接，请配置 Telegram 或 Discord 测试环境变量。')
    process.exitCode = 1
    return
  }
  const disabled = { enabled: false }
  const config = configSchema.parse({
    dataDir: join(process.cwd(), 'config', 'adapter-check'),
    log: { level: 'warn' },
    pluginLoader: { dirs: [], hotReload: false },
    command: { prefixes: ['/', '!'], suggest: 'off' },
    dispatch: { ignoreSelf: false },
    connections,
    plugins: {
      admin: disabled,
      help: disabled,
      status: disabled,
      history: disabled,
      http: disabled,
      'long-message': disabled,
      [plugin.name]: { defaultOnNewBots: true, config: { groups } },
    },
  })
  const app = createApp(config)
  app.plugins.register(plugin)
  app.events.on('dispatch.trace', ({ trace }) => {
    for (const step of trace.steps) {
      if (step.plugin === plugin.name && step.stage === 'command')
        console.log(
          trace.platform,
          step.command,
          step.outcome,
          `发送 ${trace.sent.length} 条`,
          `${step.duration} ms`,
        )
    }
  })
  let check: Promise<void> | undefined
  app.events.on('bot.online', ({ bot }) => {
    const target = groups.find((g) => g.platform === bot.platform && g.selfId === bot.selfId)
    if (!target) return
    console.log(
      bot.platform,
      bot.platform === 'discord'
        ? '已上线，发送 !test ping 开始验收。'
        : '已上线，发送 /test ping 开始验收。',
      supports(bot, 'interaction.cards') ? '原生交互' : '文字交互',
    )
    if (bot.platform === 'discord' && !check) {
      check = attachment(app, bot, target.groupId).catch((error: unknown) => {
        console.error('FAIL Discord 附件发送或清理', error instanceof Error ? error.name : 'unknown')
      })
    }
  })
  const stopped = Promise.withResolvers<void>()
  process.once('SIGINT', () => stopped.resolve())
  process.once('SIGTERM', () => stopped.resolve())
  await app.start()
  try {
    console.log('按 Ctrl+C 停止验收。')
    await stopped.promise
  } finally {
    await check
    await app.stop()
  }
}

main().catch((error) => {
  console.error('验收实例失败', error instanceof Error ? error.name : 'unknown')
  process.exitCode = 1
})
