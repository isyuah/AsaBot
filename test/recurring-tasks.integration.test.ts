import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pino from 'pino'
import { describe, expect, it, vi } from 'vitest'
import { configSchema } from '../src/core/config/schema.ts'
import { PlanClock, planRule } from '../src/core/plugin/recurrence.ts'
import {
  createApp,
  defineBusinessEvent,
  definePlugin,
  type RepeatOptions,
  type TaskHandle,
  type TaskOccurrence,
  z,
} from '../src/index.ts'
import { createTestApp } from '../src/testing/index.ts'

const hourly = { key: 'news', schedule: { every: '1h', anchor: 0 } }
const hour = 3600000
const clock = (options: RepeatOptions) => new PlanClock(planRule(options, 'UTC', 0))

describe('recurring tasks', () => {
  it('starts a fresh event tree for a manual occurrence scheduled in a listener', async () => {
    const fact = defineBusinessEvent('jobs.recorded.v1', z.string())
    const seen: { data: string; root: boolean; user?: string; group?: string }[] = []
    const plugin = definePlugin({
      name: 'jobs',
      defaultOnNewBots: true,
      setup(ctx) {
        const job = ctx.task('followup', () => ctx.events.emit(fact, 'background'))
        ctx.events.on(fact, (event) => {
          seen.push({
            data: event.data,
            root: event.id === event.rootEventId,
            user: event.actor?.userId,
            group: event.target?.id,
          })
          if (event.data === 'message') {
            job.repeat(null, hourly)
            job.runNow('news', 'one')
          }
        })
        ctx.command('schedule').action(async () => {
          await ctx.events.emit(fact, 'message')
        })
      },
    })
    const t = await createTestApp({ plugins: [plugin] })
    try {
      await t.say('/schedule')
      await vi.waitFor(() => expect(t.app.tasks.query().items[0]?.state).toBe('succeeded'))
      expect(seen).toEqual([
        { data: 'message', root: false, user: '20', group: '10' },
        { data: 'background', root: true, user: undefined, group: undefined },
      ])
    } finally {
      await t.dispose()
    }
  })

  it('limits catch-up and keeps exact boundary ticks separate across long time jumps', () => {
    const latest = clock(hourly).due(hour, 100000 * hour)
    expect(latest.ticks).toEqual([
      { scheduledAt: 99999 * hour, from: hour, through: 99999 * hour },
      { scheduledAt: 100000 * hour },
    ])
    expect(latest.next).toBe(100001 * hour)
    const backlog = clock({ ...hourly, misfire: { mode: 'catchUp', limit: 2, maxAge: '3h' } }).due(
      hour,
      6 * hour + 1,
    )
    expect(backlog.ticks.map((t) => t.scheduledAt)).toEqual([5 * hour, 6 * hour])
    expect(backlog.skips).toEqual(
      expect.arrayContaining([
        { from: hour, through: 3 * hour, reason: 'maxAge' },
        { from: 4 * hour, through: 4 * hour, reason: 'limit' },
      ]),
    )
    expect(clock({ ...hourly, misfire: { mode: 'skip' } }).due(hour, 3 * hour).ticks).toEqual([
      { scheduledAt: 3 * hour },
    ])
    const bounded = clock({ ...hourly, startAt: hour, endAt: 3 * hour })
    expect(bounded.preview(bounded.next(0))).toEqual([hour, 2 * hour])
    expect(() => clock({ ...hourly, schedule: { every: 999 } })).toThrow()
  })

  it('uses the same New York DST instants for preview and recovery', () => {
    const calendar = (cron: string) =>
      clock({
        key: 'ny',
        schedule: { cron, timezone: 'America/New_York' },
        misfire: { mode: 'catchUp', limit: 6 },
      })
    const spring = Date.parse('2026-03-08T05:00Z')
    const fall = Date.parse('2026-11-01T04:00Z')
    expect(calendar('30 2 * * *').next(spring)).toBe(spring + 2 * hour)
    const daily = calendar('30 1 * * *')
    expect(daily.preview(daily.next(fall), 2)).toEqual([fall + 1.5 * hour, fall + 26.5 * hour])
    const repeating = calendar('*/30 * * * *')
    const both = [0.5, 1, 1.5, 2, 2.5, 3].map((h) => fall + h * hour)
    expect(repeating.preview(repeating.next(fall), 6)).toEqual(both)
    expect(repeating.due(fall + hour / 2, fall + 3 * hour + 5).ticks.map((t) => t.scheduledAt)).toEqual(both)
  })

  it('isolates one-off keys, snapshots revisions and deduplicates manual requests after cleanup', async () => {
    let job!: TaskHandle<string>
    const calls: string[] = []
    const t = await createTestApp({
      config: { tasks: { maxHistory: 0 } },
      plugins: [
        definePlugin({
          name: 'jobs',
          setup(ctx) {
            job = ctx.task('digest', (payload) => calls.push(payload))
          },
        }),
      ],
    })
    try {
      const id = job.repeat('one', hourly)
      const next = job.getPlan('news')?.nextAt
      expect(job.preview(hourly)[0]).toBe(next)
      job.pause('news')
      expect(job.repeat('one', hourly)).toBe(id)
      expect(job.getPlan('news')).toMatchObject({ state: 'paused', nextAt: next, revision: 1 })
      job.resume('news')
      job.skipNext('news')
      expect(job.getPlan('news')?.nextAt).toBe(Number(next) + hour)
      const taskId = job.runNow('news', 'request')
      job.schedule('separate', { key: 'news', delay: '3h' })
      expect(job.runNow('news', 'request')).toBe(taskId)
      job.repeat('two', hourly)
      await vi.waitFor(() => expect(t.app.tasks.get(taskId)?.state).toBe('succeeded'))
      expect(calls).toEqual(['one'])
      expect(job.getPlan('news')?.lastResult).toBeUndefined()
      expect(job.get('news')?.payload).toBe('separate')
      t.app.tasks.clean()
      expect(t.app.tasks.get(taskId)).toBeUndefined()
      expect(job.runNow('news', 'request')).toBe(taskId)
      const pending = job.runNow('news', 'new-request')
      job.removePlan('news')
      expect(t.app.tasks.get(pending)?.state).toBe('cancelled')
      expect(job.repeat('again', hourly)).not.toBe(id)
      expect(job.listPlans().total).toBe(1)
    } finally {
      await t.dispose()
    }
  })

  it('restores missed ticks in order, respects pauses, rolls back failed generation and survives clock rollback', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'asa-plan-'))
    const config = configSchema.parse({ dataDir, pluginLoader: { dirs: [], hotReload: false } })
    const occurrences: TaskOccurrence[] = []
    let service!: TaskHandle<null>
    const make = () => {
      const app = createApp(config, { logger: pino({ level: 'silent' }) })
      app.plugins.register(
        definePlugin({
          name: 'test-plans',
          setup(ctx) {
            service = ctx.task('sync', (_, run) => {
              if (run.occurrence) occurrences.push(run.occurrence)
            })
          },
        }),
      )
      return app
    }
    const first = make()
    const resumed = make()
    const time = vi.spyOn(Date, 'now').mockReturnValue(10 * hour)
    try {
      await first.start()
      const id = service.repeat(null, { ...hourly, misfire: { mode: 'catchUp', limit: 2 } })
      service.repeat(null, { ...hourly, key: 'paused' })
      service.pause('paused')
      await first.stop()
      time.mockReturnValue(14 * hour + 100)
      await resumed.start()
      await vi.waitFor(() => expect(occurrences.map((o) => o.scheduledAt)).toEqual([13 * hour, 14 * hour]))
      expect(service.getPlan('paused')?.state).toBe('paused')
      expect(resumed.tasks.plans.skips(id)).toEqual([
        { from: 11 * hour, through: 12 * hour, reason: 'limit' },
      ])
      time.mockReturnValue(15 * hour)
      const db = resumed.storage.db
      db.exec(
        `CREATE TRIGGER fail_cursor BEFORE UPDATE OF next_at ON task_plans BEGIN SELECT RAISE(ABORT, 'cursor fault'); END`,
      )
      expect(() => service.skipNext('news')).toThrow('cursor fault')
      expect(service.getPlan('news')?.nextAt).toBe(15 * hour)
      expect(resumed.tasks.query({ planId: id }).total).toBe(2)
      db.exec('DROP TRIGGER fail_cursor')
      service.skipNext('news')
      await vi.waitFor(() => expect(occurrences).toHaveLength(3))
      time.mockReturnValue(12 * hour)
      service.pause('news')
      service.resume('news')
      expect(service.getPlan('news')?.nextAt).toBe(17 * hour)
    } finally {
      time.mockRestore()
      await first.stop()
      await resumed.stop()
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('bounds concurrency and keeps only the latest queued tick while a handler is running', async () => {
    const gate = Promise.withResolvers<void>()
    let job!: TaskHandle<null>
    const calls: TaskOccurrence[] = []
    const time = vi.spyOn(Date, 'now').mockReturnValue(hour)
    const t = await createTestApp({
      plugins: [
        definePlugin({
          name: 'jobs',
          defaultOnNewBots: true,
          setup(ctx) {
            job = ctx.task('queue', async (_, run) => {
              if (run.occurrence) calls.push(run.occurrence)
              await gate.promise
            })
          },
        }),
      ],
    })
    try {
      const id = job.repeat(null, { ...hourly, overlap: 'queueLatest' })
      job.repeat(null, { ...hourly, key: 'parallel', overlap: 'parallel', maxConcurrent: 2 })
      job.repeat(null, { ...hourly, key: 'blocked', target: 'virtual:10000:group:10' })
      t.app.storage.setGroupEnabled('jobs', 'virtual:10000:group:10', false)
      const trigger = (now: number) => {
        time.mockReturnValue(now)
        job.schedule(null, { delay: '1d', key: 'wake' })
      }
      trigger(2 * hour)
      await vi.waitFor(() => expect(calls).toHaveLength(2))
      trigger(3 * hour)
      await vi.waitFor(() => expect(calls).toHaveLength(3))
      trigger(4 * hour)
      await vi.waitFor(() => expect(job.getPlan('news')?.nextAt).toBe(5 * hour))
      expect(calls).toHaveLength(3)
      expect(t.app.tasks.query({ planId: id, state: 'pending' }).items.map((t) => t.runAt)).toEqual([
        4 * hour,
      ])
      gate.resolve()
      await vi.waitFor(() => expect(calls).toHaveLength(5))
      expect(calls.filter((o) => o.planKey === 'news').map((o) => o.scheduledAt)).toEqual([
        2 * hour,
        4 * hour,
      ])
      expect(calls.some((o) => o.planKey === 'blocked')).toBe(false)
    } finally {
      gate.resolve()
      time.mockRestore()
      await t.dispose()
    }
  })

  it('requires panel authentication, rejects stale changes and links manual instances', async () => {
    const password = randomUUID()
    let job!: TaskHandle<null>
    const t = await createTestApp({
      config: { server: { port: 0, panelPassword: password } },
      plugins: [
        definePlugin({
          name: 'plans',
          setup(ctx) {
            job = ctx.task('example', () => {})
          },
        }),
      ],
    })
    try {
      const id = job.repeat(null, hourly)
      const base = `http://127.0.0.1:${t.app.server?.address()?.port}/api/panel`
      expect((await fetch(`${base}/task-plans`)).status).toBe(401)
      const login = await fetch(`${base}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      })
      const cookie = login.headers.get('set-cookie')?.split(';')[0]
      if (!cookie) throw new Error('Login failed')
      const request = (suffix: string, data?: object) =>
        fetch(`${base}/task-plans/${id}${suffix}`, {
          method: data ? 'POST' : 'GET',
          headers: { cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        })
      expect(await (await request('/preview')).json()).toEqual(job.preview(hourly))
      expect((await request('/pause', { version: 1 })).ok).toBe(true)
      const conflict = await request('/resume', { version: 1 })
      expect(conflict.status).toBe(409)
      expect(await conflict.json()).toMatchObject({ version: 2 })
      const body = { version: 2, requestId: 'manual' }
      const manual = await (await request('/runNow', body)).json()
      expect(await (await request('/runNow', body)).json()).toEqual(manual)
      expect(await (await request('/instances')).json()).toMatchObject({
        total: 1,
        items: [{ occurrence: { planId: id, trigger: 'manual' } }],
      })
    } finally {
      await t.dispose()
    }
  })
})
