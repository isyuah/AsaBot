import { Hono } from 'hono'
import { z } from 'zod'
import type { App } from '../../core/app.ts'
import type { Context } from '../../core/plugin/context.ts'
import { definePlugin } from '../../core/plugin/definition.ts'
import { createCenter } from './center.ts'
import type { NotificationService } from './contracts.ts'
import { detail, history, migration, snapshot } from './records.ts'
import { render } from './routing.ts'
import { check, NotificationError, routingSchema, saveSchema, simulationSchema } from './schema.ts'
import { authenticate, decode, normalize, pluginInput, readBody, readJson } from './sources.ts'

export type {
  NotificationInput,
  NotificationLevel,
  NotificationResult,
  NotificationService,
} from './contracts.ts'

declare module '@asabot/core' {
  interface Services {
    notifications: NotificationService
  }
}
const previewSchema = simulationSchema.extend({
  config: routingSchema.optional(),
  templateId: z.string().optional(),
})
const retrySchema = z.strictObject({ item: z.int().positive(), confirm: z.boolean() })
const querySchema = z.object({
  q: z.string().max(160).default(''),
  status: z.string().max(16).default(''),
  offset: z.coerce.number().int().nonnegative().default(0),
})
const maxConfig = 1024 * 1024
export function createNotifications(app: App) {
  let active: { ctx: Context; center: Awaited<ReturnType<typeof createCenter>> } | undefined
  const webhook = new Hono()
  webhook.onError((error, c) => {
    if (error instanceof NotificationError) return c.json({ error: error.message }, error.status)
    app.logger.error({ err: error, plugin: 'notifications' }, 'Webhook 接收失败')
    return c.json({ error: '接收失败' }, 500)
  })
  webhook.post('/:id', async (c) => {
    if (!active) throw new NotificationError('通知中心未启用', 404)
    const { ctx, center } = active
    const bytes = await readBody(c.req.raw)
    if (ctx.lifecycleSignal.aborted) throw new NotificationError('通知中心已重新加载，请重试', 503)
    const id = c.req.param('id')
    const source = center.config.sources.find((item) => item.id === id)
    if (!source?.enabled) throw new NotificationError('来源不可用', 404)
    const credential = authenticate(ctx.credentials, c.req.raw, source, bytes)
    const eventType = source.preset === 'github' ? c.req.header('x-github-event') : undefined
    if (eventType === 'ping') return c.json({ ok: true })
    const input = normalize(decode(bytes), source, credential.id, eventType)
    input.key =
      c.req.header('idempotency-key') ??
      (source.preset === 'github' ? c.req.header('x-github-delivery') : undefined) ??
      input.key
    if (input.key !== undefined && (!input.key.trim() || input.key.length > 256))
      throw new NotificationError('幂等键长度应为 1 至 256')
    const result = await center.publish(input, true)
    const status = result.status === 'failed' ? 502 : result.failed ? 207 : result.pending ? 202 : 200
    return c.json({ ok: status !== 502, ...result }, status)
  })

  const plugin = definePlugin({
    name: 'notifications',
    description: '通知中心 · 接收 Webhook 和插件通知，按规则投递到机器人会话',
    defaultOnNewBots: true,
    credentials: {
      webhook: { title: '入站 Webhook', description: '为不同调用方单独创建凭据，在通知中心绑定来源。' },
    },
    async setup(ctx) {
      ctx.migrate([migration])
      const center = await createCenter(ctx, app)
      ctx.provideScoped('notifications', (consumer) => ({
        publish(input) {
          consumer.signal.throwIfAborted()
          return center.publish(pluginInput(consumer.plugin, input))
        },
      }))
      ctx.panel.route((router) => {
        router.onError((error, c) => {
          if (error instanceof NotificationError)
            return c.json({ error: { code: 'NOTIFICATION', message: error.message } }, error.status)
          ctx.logger.error({ err: error }, '通知中心操作失败')
          return c.json({ error: { code: 'NOTIFICATION', message: '通知中心操作失败' } }, 500)
        })
        router.get('/config', (c) => c.json(center.view()))
        router.put('/config', async (c) =>
          c.json(await center.update(check(saveSchema, await readJson(c.req.raw, maxConfig)))),
        )
        router.get('/versions/:revision', (c) =>
          c.json(snapshot(ctx.db, check(z.coerce.number().int().positive(), c.req.param('revision')))),
        )
        router.post('/preview', async (c) => {
          const {
            config = center.config,
            templateId,
            ...sample
          } = check(previewSchema, await readJson(c.req.raw, maxConfig))
          const template = config.templates.find((t) => t.id === templateId)
          if (template) {
            const { event } = center.sample(sample, config)
            const examples = ['', ...Object.keys(template.variants)].map((platform) => ({
              platform,
              message: render(event, platform, template),
            }))
            return c.json({ event, trace: [], destinations: [], examples })
          }
          return c.json(await center.preview(sample, config))
        })
        router.post('/test', async (c) => {
          const { revision, targets, ...sample } = check(
            simulationSchema.extend({
              revision: z.int().nonnegative(),
              targets: z.array(z.string()).min(1).max(100),
            }),
            await readJson(c.req.raw, maxConfig),
          )
          if (center.view().revision !== revision) throw new NotificationError('路由已更新，请重新模拟', 409)
          return c.json(await center.test(sample, targets))
        })
        router.get('/records', (c) => {
          const { status, q, offset } = check(querySchema, c.req.query())
          return c.json(history(ctx.db, status, q, offset))
        })
        router.get('/records/:id', (c) => c.json(detail(ctx.db, c.req.param('id'))))
        router.post('/records/:id/retry', async (c) => {
          const { item, confirm } = check(retrySchema, await readJson(c.req.raw))
          const id = c.req.param('id')
          await center.queue.retry(id, item, confirm)
          return c.json(detail(ctx.db, id))
        })
      })
      active = { ctx, center }
      ctx.onDispose(() => {
        active = undefined
      })
    },
  })
  return { plugin, webhook }
}
