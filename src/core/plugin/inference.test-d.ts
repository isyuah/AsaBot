import { expectTypeOf } from 'vitest'
import { z } from 'zod'
import { defineBusinessEvent } from './business-event.ts'
import { definePlugin } from './definition.ts'

definePlugin({
  name: 'typed',
  config: z.object({ amount: z.string().transform(Number) }),
  setup(ctx) {
    expectTypeOf(ctx.config.amount).toEqualTypeOf<number>()
    const event = defineBusinessEvent('typed.saved.v1', z.object({ ids: z.array(z.string()) }))
    ctx.events.on(event, (message) => {
      expectTypeOf(message.name).toEqualTypeOf<'typed.saved.v1'>()
      expectTypeOf(message.data.ids).toEqualTypeOf<readonly string[]>()
    })
    expectTypeOf(ctx.events.emit<typeof event>)
      .parameter(1)
      .toEqualTypeOf<{ ids: string[] }>()
  },
})

definePlugin({
  name: 'no-config',
  setup(ctx) {
    expectTypeOf(ctx.config).toEqualTypeOf<undefined>()
  },
})
