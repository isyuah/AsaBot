import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pino from 'pino'
import { expect, it, vi } from 'vitest'
import { VirtualAdapter } from '../src/adapters/virtual/index.ts'
import { configSchema } from '../src/core/config/schema.ts'
import {
  type BusinessEventReport,
  createApp,
  defineBusinessEvent,
  definePlugin,
  formatTarget,
  plainText,
  seg,
  type TaskHandle,
  z,
} from '../src/index.ts'

it('registers from a quoted poster once, reconciles saved facts and restores weekly notifications', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'asa-signup-'))
  const config = configSchema.parse({
    dataDir,
    connections: [],
    pluginLoader: { dirs: [], hotReload: false },
  })
  const completed = defineBusinessEvent(
    'signup.completed.v1',
    z.object({ activity: z.string(), hour: z.number() }),
  )
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-02T00:00Z'))
  let report: BusinessEventReport | undefined
  let plans!: TaskHandle<string>
  const make = () => {
    const app = createApp(config, { logger: pino({ level: 'silent' }) })
    const mock = new VirtualAdapter(app, {
      capabilities: {
        actions: [
          'sendGroup',
          'sendPrivate',
          'getMessage',
          'media.read',
          'progress.stream',
          'interaction.cards',
        ],
      },
    })
    app.useAdapter(mock)
    app.plugins.register(
      definePlugin({
        name: 'signup',
        defaultOnNewBots: true,
        setup(ctx) {
          ctx.migrate(['CREATE TABLE registrations (activity TEXT PRIMARY KEY,target TEXT NOT NULL)'])
          ctx.on('message', async (session) => {
            if (session.text !== '报名') return
            const progress = await session.progress('读取海报')
            const [ref] = await session.media.list({ source: 'reply', kind: 'image' })
            if (!ref) throw new Error('Missing poster')
            const image = await session.media.read(ref)
            await progress.update('识别活动')
            await progress.finish(image.data.toString())
            const choice = await session.ui.select({
              title: '选择场次',
              options: [{ id: 'pm', label: '下午', value: 14 }],
            })
            if (choice.status !== 'submitted') return
            const activity = 'reading'
            ctx.db.prepare('INSERT INTO registrations VALUES(?,?)').run(activity, session.channelKey)
            report = await ctx.events.emit(completed, { activity, hour: choice.value })
          })
        },
      }),
    )
    app.plugins.register(
      definePlugin({
        name: 'stats',
        defaultOnNewBots: true,
        setup(ctx) {
          ctx.events.on(completed, () => {
            throw new Error('statistics unavailable')
          })
        },
      }),
    )
    app.plugins.register(
      definePlugin({
        name: 'reminder',
        defaultOnNewBots: true,
        depends: ['signup'],
        setup(ctx) {
          plans = ctx.task<string>(
            'weekly',
            async (activity, run) => {
              if (!run.occurrence?.target) throw new Error('Missing reminder target')
              await ctx.send(run.occurrence.target, `提醒 ${activity}`)
            },
            { retry: { maxRetries: 2, delay: 10 } },
          )
          const register = (activity: string, target: string) =>
            plans.repeat(activity, {
              key: `${activity}@${target}`,
              target,
              schedule: { cron: '0 8 * * 6', timezone: 'Asia/Shanghai' },
              misfire: { mode: 'latest', maxAge: '2h' },
            })
          for (const row of ctx.db.prepare('SELECT * FROM registrations').all())
            register(String(row.activity), String(row.target))
          ctx.events.on(completed, (event) => {
            if (event.target) register(event.data.activity, formatTarget(event.target))
          })
        },
      }),
    )
    return { app, mock }
  }
  const first = make()
  const second = make()
  try {
    await first.app.start()
    const poster = seg.image('poster')
    first.mock.bot.registerMedia(poster, Buffer.from('周六读书会'))
    const options = { group: '10', user: '20' }
    const original = await first.mock.dispatchMessage([poster], options)
    await first.mock.receive([seg.reply(original.messageId), seg.text('报名')], options)
    expect(first.mock.bot.sends.map((s) => plainText(s.message))).toContain('周六读书会')
    const id = first.mock.bot.actions.find((action) => action.action === 'interaction.present')?.params
      .interactionId
    if (typeof id !== 'string') throw new Error('Missing signup card')
    await first.mock.click(id, 'select', 'pm', { eventId: 'one' })
    await first.mock.click(id, 'select', 'pm', { eventId: 'one' })
    expect(report?.results.map((r) => r.status).sort()).toEqual(['failed', 'handled'])
    expect(plans.listPlans().total).toBe(1)
    const planId = plans.listPlans().items[0]?.id
    first.app.storage.db
      .prepare('INSERT INTO registrations VALUES(?,?)')
      .run('missed', 'virtual:10000:group:10')
    await first.app.stop()
    now.mockReturnValue(Date.parse('2026-01-03T00:30Z'))
    await second.app.start()
    await vi.waitFor(() =>
      expect(second.app.tasks.query({ planId }).items).toMatchObject([
        { attempt: 1, state: 'succeeded', occurrence: { trigger: 'automatic', planId } },
      ]),
    )
    await vi.waitFor(() =>
      expect(second.mock.bot.sends.map((s) => plainText(s.message))).toEqual(['提醒 reading']),
    )
    expect(plans.listPlans().total).toBe(2)
    await second.app.plugins.reload('reminder')
    expect(plans.listPlans().total).toBe(2)
    expect(plans.getPlan('reading@virtual:10000:group:10')?.id).toBe(planId)
    expect(plans.removePlan('reading@virtual:10000:group:10')).toBe(true)
  } finally {
    now.mockRestore()
    await first.app.stop()
    await second.app.stop()
    await rm(dataDir, { recursive: true, force: true })
  }
})
