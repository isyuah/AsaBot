import { z } from 'zod'
import type { App } from '../../core/app.ts'
import { definePlugin } from '../../core/plugin/definition.ts'
import { createCenter, legacySource } from './center.ts'
import type { NotificationService } from './contracts.ts'
import { detail, history, migration, rememberBindings, snapshot } from './records.ts'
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
  return definePlugin({
    name: 'webhook-inbox',
    description: '通知中心 · 接收 Webhook 和插件通知，按规则投递到机器人会话',
    defaultOnNewBots: true,
    credentials: {
      ingest: { title: '入站 Webhook', description: '为不同调用方单独创建凭据，在通知中心绑定来源。' },
    },
    config: z.object({
      targets: z
        .array(
          z
            .string()
            .trim()
            .min(1)
            .meta({ 'x-asabot-options': { source: 'targets' } }),
        )
        .max(10)
        .default([])
        .meta({
          title: '原有通知目标',
          description: '适用于迁移前的 /notify 和 /gotify。新来源在通知中心配置路由。',
        }),
      titlePrefix: z.string().trim().max(50).default('').meta({ title: '原有标题前缀' }),
    }),
    async setup(ctx) {
      ctx.migrate([migration, rememberBindings])
      const center = await createCenter(ctx, app)
      ctx.provideScoped('notifications', (consumer) => ({
        publish(input) {
          consumer.signal.throwIfAborted()
          return center.publish(pluginInput(consumer.plugin, input))
        },
      }))
      ctx.route((router) => {
        router.onError((error, c) => {
          if (error instanceof NotificationError) return c.json({ error: error.message }, error.status)
          ctx.logger.error({ err: error }, 'Webhook 接收失败')
          return c.json({ error: '接收失败' }, 500)
        })
        router.get('/health', (c) => c.json({ ok: true, plugin: ctx.name }))
        router.on('POST', ['/notify', '/gotify', '/in/:id'], async (c) => {
          const id = c.req.param('id')
          const legacy = c.req.path === '/gotify' ? 'gotify' : 'json'
          const bytes = await readBody(c.req.raw)
          const config = center.config
          const declared = config.sources.find((source) => source.id === id)
          if (id && !declared?.enabled) throw new NotificationError('来源不可用', 404)
          const credential = authenticate(
            ctx.credentials,
            c.req.raw,
            declared?.preset ?? legacy,
            bytes,
            declared?.credentials,
          )
          const bound =
            declared ?? config.sources.find((source) => source.credentials.includes(credential.id))
          if (bound && (!bound.enabled || (!id && bound.preset !== legacy)))
            throw new NotificationError('入站凭据无效', 401)
          if (
            !bound &&
            ctx.db.prepare('SELECT 1 FROM notice_bound_credentials WHERE id=?').get(credential.id)
          )
            throw new NotificationError('该凭据需要绑定来源', 401)
          if (!bound && (!config.legacy || !center.legacyTargets().length))
            throw new NotificationError('尚未配置通知目标', 503)
          const source = bound ?? legacySource(legacy)
          const eventType = source.preset === 'github' ? c.req.header('x-github-event') : undefined
          if (eventType === 'ping') return c.json({ ok: true })
          const input = normalize(decode(bytes), source, credential.id, eventType)
          input.key =
            c.req.header('idempotency-key') ??
            (source.preset === 'github' ? c.req.header('x-github-delivery') : undefined) ??
            input.key
          if (input.key !== undefined && (!input.key.trim() || input.key.length > 256))
            throw new NotificationError('幂等键长度应为 1 至 256')
          const result = await center.publish(input, Boolean(id))
          const status = result.status === 'failed' ? 502 : result.failed ? 207 : result.pending ? 202 : 200
          return c.json({ ok: status !== 502, ...result }, status)
        })
      })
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
    },
  })
}
