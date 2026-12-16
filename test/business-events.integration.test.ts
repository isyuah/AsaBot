import { describe, expect, it } from 'vitest'
import {
  BusinessEventError,
  type BusinessEventReport,
  type BusinessEvents,
  defineBusinessEvent,
  definePlugin,
  z,
} from '../src/index.ts'
import { createTestApp } from '../src/testing/index.ts'

const completed = defineBusinessEvent('signup.completed.v1', z.object({ seats: z.number().int().positive() }))

describe('business events', () => {
  it('matches independent contracts and isolates concurrent listeners in their original scope', async () => {
    let report: BusinessEventReport | undefined
    let observed: unknown
    const ready = Promise.withResolvers<void>()
    const notify = definePlugin({
      name: 'notify',
      defaultOnNewBots: true,
      setup(ctx) {
        ctx.events.on(
          defineBusinessEvent('signup.completed.v1', z.object({ seats: z.number() })),
          async (event) => {
            await ready.promise
            observed = event
            if (event.target) await ctx.send(event.target, `报名 ${event.data.seats}`)
          },
        )
        ctx.events.on(completed, () => {
          ready.resolve()
          throw new Error('private details')
        })
        ctx.events.on(defineBusinessEvent('signup.completed.v1', z.object({ seats: z.string() })), () => {
          throw new Error('incompatible')
        })
        ctx.events.on(completed, () => new Promise(() => {}), { timeout: 20 })
        ctx.events.on(completed, () => undefined, { scope: 'global' })
        ctx.events.on(defineBusinessEvent('signup.completed.v2', z.object({})), () => undefined)
      },
    })
    const signup = definePlugin({
      name: 'signup',
      defaultOnNewBots: true,
      setup(ctx) {
        ctx.command('register').action(async () => {
          report = await ctx.events.emit(completed, { seats: 2 })
        })
      },
    })
    const t = await createTestApp({ plugins: [notify, signup] })
    try {
      expect(await t.say('/register')).toContain('报名 2')
      expect(report?.results.map((item) => item.status)).toEqual([
        'handled',
        'failed',
        'failed',
        'timeout',
        'skipped',
      ])
      expect(JSON.stringify(report)).not.toContain('private details')
      expect(observed).toMatchObject({
        sourcePlugin: 'signup',
        actor: { userId: '20' },
        target: { platform: 'virtual', selfId: '10000', type: 'group', id: '10' },
        parentEventId: expect.any(String),
      })
      expect(Object.isFrozen(observed)).toBe(true)
    } finally {
      await t.dispose()
    }
  })
  it('checks ownership, JSON and ancestry, removes failed setup and cancels in-flight subscriptions', async () => {
    let bus: BusinessEvents | undefined
    const entered = Promise.withResolvers<void>()
    const failed = definePlugin({
      name: 'broken',
      setup(ctx) {
        ctx.events.on(completed, () => undefined)
        throw new Error('setup')
      },
    })
    const plugin = definePlugin({
      name: 'signup',
      setup(ctx) {
        bus = ctx.events
      },
    })
    const t = await createTestApp({ plugins: [failed, plugin] })
    try {
      if (!bus) throw new Error('Missing signup context')
      const events = bus
      expect((await events.emit(completed, { seats: 1 })).results).toEqual([])
      await expect(events.emit(completed, { seats: -1 })).rejects.toThrow(BusinessEventError)
      await expect(events.emit(defineBusinessEvent('other.ok.v1', z.unknown()), {})).rejects.toThrow(
        BusinessEventError,
      )
      const raw = defineBusinessEvent('signup.raw.v1', z.unknown())
      for (const invalid of [new Date(), Buffer.alloc(1), { fn: () => 1 }, { token: 'sensitive' }, NaN])
        await expect(events.emit(raw, invalid)).rejects.toThrow(BusinessEventError)
      const dispose = events.on(completed, () => events.emit(completed, { seats: 1 }))
      expect((await events.emit(completed, { seats: 1 })).results[0]?.status).toBe('failed')
      dispose()
      const stop = events.on(completed, () => {
        entered.resolve()
        return new Promise(() => {})
      })
      const result = events.emit(completed, { seats: 1 })
      await entered.promise
      stop()
      stop()
      expect((await result).results[0]?.status).toBe('cancelled')
      await t.app.whenIdle()
    } finally {
      await t.dispose()
    }
  })

  it('preserves the root event and filters both ends of targeted publication', async () => {
    let events: BusinessEvents | undefined
    let nested: unknown
    const counted = defineBusinessEvent('stats.counted.v1', z.number())
    const target = 'virtual:10000:group:10'
    const signup = definePlugin({
      name: 'signup',
      defaultOnNewBots: true,
      setup(ctx) {
        events = ctx.events
        ctx.events.on(counted, (event) => {
          nested = event
        })
      },
    })
    const stats = definePlugin({
      name: 'stats',
      defaultOnNewBots: true,
      setup(ctx) {
        ctx.events.on(completed, (event) => ctx.events.emit(counted, event.data.seats))
      },
    })
    const t = await createTestApp({ plugins: [signup, stats] })
    try {
      if (!events) throw new Error('Missing signup context')
      const first = await events.emit(completed, { seats: 2 }, { target })
      expect(nested).toMatchObject({
        rootEventId: first.id,
        parentEventId: first.id,
        data: 2,
        target: { id: '10' },
      })
      t.app.storage.setGroupEnabled('stats', target, false)
      const second = await events.emit(completed, { seats: 3 }, { target })
      expect(second.results).toMatchObject([{ plugin: 'stats', status: 'skipped' }])
      t.app.storage.setGroupEnabled('signup', target, false)
      await expect(events.emit(completed, { seats: 1 }, { target })).rejects.toThrow(BusinessEventError)
      await expect(events.emit(completed, { seats: 1 }, { target: 'virtual:group:10' })).rejects.toThrow(
        BusinessEventError,
      )
    } finally {
      await t.dispose()
    }
  })
})
