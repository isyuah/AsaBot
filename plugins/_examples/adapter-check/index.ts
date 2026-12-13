import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  definePlugin,
  formatTarget,
  isSegment,
  MediaError,
  type Session,
  seg,
  supports,
  z,
} from '@asabot/core'
import { isDiscordNotice } from '@asabot/core/discord'
import { isTelegramNotice, isTelegramSession } from '@asabot/core/telegram'
import { registerInteractions } from './interactions.ts'

const group = z.object({ platform: z.string().min(1), selfId: z.string().min(1), groupId: z.string().min(1) })
const help = [
  '在当前群或话题发送 /test 加下列命令',
  'ping · thread · permission · event',
  'media（附带文件）· reply（回复消息）',
  'stream · stream cancel · button · form · poll',
  'select · multi · menu · page · carousel',
  'task · task stop',
].join('\n')

async function echoMedia(session: Session, signal: AbortSignal, source: 'message' | 'reply') {
  const refs = await session.media.list({ source, signal })
  if (!refs.length) {
    if (source === 'message') return '请给附件加上 /test media，或回复附件发送 /test reply。'
    const quote = session.message.find((part) => isSegment(part, 'reply'))
    return quote ? `已识别引用 ${quote.data.id}，未找到可读附件。` : '请引用一条消息发送 /test reply。'
  }
  const report: string[] = []
  for (const ref of refs) {
    const options = { signal, maxBytes: 8 * 1024 * 1024 }
    try {
      const stream = await session.media.open(ref, options)
      const hash = createHash('sha256')
      try {
        for await (const chunk of stream.chunks) hash.update(chunk)
      } finally {
        await stream.close()
      }
      const { data } = await session.media.read(ref, options)
      const digest = hash.digest('hex')
      if (createHash('sha256').update(data).digest('hex') !== digest) {
        report.push(`${ref.kind} 两次读取的内容不同`)
        continue
      }
      await session.send(seg.file(data, { name: ref.name ?? `${ref.kind}.bin` }))
      report.push(`${ref.kind} ${data.length} 字节，SHA-256 前 12 位 ${digest.slice(0, 12)}`)
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof MediaError)) throw error
      report.push(`${ref.kind} ${error.code}，单个附件上限 8 MiB`)
    }
  }
  return report.join('\n')
}

export default definePlugin({
  name: 'adapter-check',
  description: '在指定机器人和群内验收消息、交互和持久任务',
  config: z.object({ groups: z.array(group).default([]) }),
  setup(ctx) {
    function allowed(platform: string, selfId: string | undefined, groupId: string | undefined) {
      return ctx.config.groups.some(
        (g) => g.platform === platform && g.selfId === selfId && g.groupId === groupId,
      )
    }
    const scope = ctx.filter(
      (event) =>
        'groupId' in event &&
        allowed(event.platform, event.selfId, event.groupId) &&
        (event.kind !== 'message' || event.userId !== event.selfId),
    )
    scope.command('test').action(() => help)
    scope
      .command('test ping')
      .action(({ session }) => `pong · ${session.platform} · ${session.thread?.id ?? '主会话'}`)
    scope.command('test thread').action(({ session }) => `当前回复目标 ${formatTarget(session.target)}`)
    scope
      .command('test media [files:rest]')
      .action(({ session, signal }) => echoMedia(session, signal, 'message'))
    scope.command('test reply').action(({ session, signal }) => echoMedia(session, signal, 'reply'))
    scope.command('test permission').action(async ({ session }) => {
      const { bot, groupId, userId } = session
      if (!groupId || !supports(bot, 'getGroupMember')) return '当前连接不支持成员查询。'
      const self = await bot.getGroupMember(groupId, bot.selfId)
      if (isTelegramSession(session) && session.raw.sender_chat)
        return `机器人 ${self.role ?? '未知'} · 以聊天身份发言，个人角色不可见`
      const sender = await bot.getGroupMember(groupId, userId)
      return `机器人 ${self.role ?? '未知'} · 发起人 ${sender.role ?? '未知'} · 框架管理员 ${session.isBotAdmin ? '是' : '否'}`
    })
    scope.command('test stream [mode:finish|cancel=finish]').action(async ({ session, args, signal }) => {
      const progress = await session.progress('1/3 已收到命令', { sendInitial: true, signal })
      await delay(1100, undefined, { signal })
      await progress.update('2/3 已更新原消息')
      await delay(1100, undefined, { signal })
      if (args.mode === 'cancel') {
        await progress.cancel()
        await session.send('已取消进度回复')
      } else await progress.finish(`3/3 完成，回复方式 ${progress.mode}`)
    })
    registerInteractions(scope)

    // Only retain event names, never message contents or attachment URLs.
    scope.on('notice', (event) => {
      if (!event.groupId) return
      const thread = isDiscordNotice(event) || isTelegramNotice(event) ? event.thread : undefined
      const key = formatTarget({
        platform: event.platform,
        selfId: event.selfId,
        type: 'group',
        id: event.groupId,
        thread,
      })
      const recent = ctx.store.get<string[]>(key) ?? []
      ctx.store.set(key, [...recent.slice(-7), event.name], { ttl: '10m' })
    })
    scope.command('test event').action(({ session }) => {
      const recent = ctx.store.get<string[]>(formatTarget(session.target))
      return recent?.join('\n') ?? '请编辑消息或添加反应后再查。缺少话题标识的事件在主会话查看。'
    })

    const reminder = ctx.task<null>('check', async (_, run) => {
      const target = run.occurrence?.target
      if (target?.type !== 'group' || !allowed(target.platform, target.selfId, target.id)) return
      run.signal.throwIfAborted()
      await ctx.send(target, `周期验收 · ${formatTarget(target)}`)
    })
    const taskKey = (session: Session) => JSON.stringify([formatTarget(session.target), session.userId])
    scope.command('test task').action(({ session }) => {
      const key = taskKey(session)
      const now = Date.now()
      const plan = reminder.getPlan(key)
      if (plan?.state === 'active') return '此会话已有验收计划，可发送 /test task stop 停止。'
      reminder.repeat(null, {
        key,
        target: session.target,
        schedule: { every: '30s', anchor: now },
        startAt: now + 30000,
        endAt: now + 61000,
        misfire: { mode: 'latest', maxAge: '1m' },
        overlap: 'skip',
      })
      return '将在 30 秒、60 秒后各发一次，发送 /test task stop 可提前停止。'
    })
    scope
      .command('test task stop')
      .action(({ session }) =>
        reminder.removePlan(taskKey(session)) ? '已停止验收计划。' : '没有验收计划。',
      )
  },
})
