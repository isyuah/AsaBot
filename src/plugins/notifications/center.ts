import type { App } from '../../core/app.ts'
import type { Context } from '../../core/plugin/context.ts'
import type {
  CenterView,
  NotificationResult,
  PreviewInput,
  RoutingConfig,
  RoutingSnapshot,
} from './contracts.ts'
import { deliveryIssue, deliveryQueue } from './delivery.ts'
import { applyPolicy, atomic, cleanup, detail, fingerprint, record, save, snapshot } from './records.ts'
import { route } from './routing.ts'
import { NotificationError, validateConfig } from './schema.ts'
import { engineFor, type ScriptEngine, validateScripts } from './script.ts'
import { type Incoming, normalize, pluginInput } from './sources.ts'

export async function createCenter(ctx: Context, app: App) {
  const db = ctx.db
  const timezone = app.config.timezone
  const queue = deliveryQueue(ctx, app)
  let current = snapshot(db)
  let engine = await engineFor(current.config.rules)
  ctx.interval('1h', () => cleanup(db))
  function view(): CenterView {
    const versions = db
      .prepare('SELECT revision,time FROM notice_configs ORDER BY revision DESC')
      .all()
      .map((row) => ({ revision: Number(row.revision), time: Number(row.time) }))
    return {
      ...current,
      versions,
      timezone,
      publishers: ctx.serviceConsumers('notifications'),
    }
  }
  async function update(input: RoutingSnapshot) {
    const { config } = input
    validateConfig(config)
    const nextEngine = await engineFor(config.rules)
    ctx.lifecycleSignal.throwIfAborted()
    validateScripts(nextEngine, config.rules)
    const known = new Set(ctx.credentials.list({ group: 'webhook' }).map((item) => item.id))
    for (const source of config.sources)
      for (const id of source.credentials) {
        if (
          !known.has(id) &&
          !current.config.sources.find((s) => s.id === source.id)?.credentials.includes(id)
        )
          throw new NotificationError('所选凭据已撤销，请重新选择')
      }
    current = save(db, input)
    engine = nextEngine
    return view()
  }
  function plan({ event }: Incoming, config: RoutingConfig, js: ScriptEngine | undefined, test: boolean) {
    let credentials: Map<string, string> | undefined
    const context = {
      timezone,
      engine: js,
      credentialName(id: string) {
        credentials ??= new Map(ctx.credentials.list({ group: 'webhook' }).map((c) => [c.id, c.label]))
        return credentials.get(id) ?? '已撤销凭据'
      },
      readState: (id: string) => {
        const saved = current.config.rules.find((rule) => rule.id === id)
        const draft = config.rules.find((rule) => rule.id === id)
        if (saved?.script !== draft?.script) return '{}'
        return String(db.prepare('SELECT value FROM notice_state WHERE rule=?').get(id)?.value ?? '{}')
      },
    }
    const result = route(event, config, context)
    if (!test) applyPolicy(db, result.preview, config)
    return result
  }
  function sample(input: PreviewInput, config: RoutingConfig) {
    if (input.source.startsWith('plugin:')) return pluginInput(input.source.slice(7), input.payload)
    const source = config.sources.find((s) => s.id === input.source)
    if (!source) throw new NotificationError('请选择消息来源')
    if (!source.enabled) throw new NotificationError('此消息来源已停用')
    if (input.credentialId && !source.credentials.includes(input.credentialId))
      throw new NotificationError('凭据不属于此来源')
    return normalize(input.payload, source, input.credentialId ?? source.credentials[0], input.eventType)
  }
  async function preview(input: PreviewInput, config: RoutingConfig) {
    validateConfig(config)
    const js = await engineFor(config.rules)
    ctx.lifecycleSignal.throwIfAborted()
    validateScripts(js, config.rules)
    const result = plan(sample(input, config), config, js, false)
    for (const dest of result.preview.destinations)
      dest.warning = deliveryIssue(app, ctx.name, dest.target)?.message
    return result.preview
  }
  async function publish(
    input: Incoming,
    background = false,
    testTargets?: string[],
  ): Promise<NotificationResult> {
    const test = testTargets !== undefined
    ctx.lifecycleSignal.throwIfAborted()
    const key =
      !test && input.key ? fingerprint(input.event.source, input.event.credentialId, input.key) : null
    const prior = key ? db.prepare('SELECT id FROM notices WHERE fingerprint=?').get(key) : undefined
    let id: string
    if (prior) id = String(prior.id)
    else {
      const config = current.config
      const { preview, states } = plan(input, config, engine, test)
      if (
        testTargets &&
        (!testTargets.length ||
          JSON.stringify(testTargets) !== JSON.stringify(preview.destinations.map((d) => d.target)))
      )
        throw new NotificationError('投递目标已变更，请重新模拟', 409)
      const saved = atomic(db, () => record(db, preview, states, config, key, test))
      id = saved.id
      await queue.dispatch(saved.batches, background)
    }
    const { status, delivered, pending, failed } = detail(db, id)
    return { id, status, delivered, pending, failed }
  }
  return {
    view,
    sample,
    update,
    preview,
    publish,
    queue,
    get config() {
      return current.config
    },
    test(input: PreviewInput, targets: string[]) {
      const incoming = sample(input, current.config)
      const id = incoming.event.credentialId
      if (id && !ctx.credentials.list({ group: 'webhook' }).some((credential) => credential.id === id))
        throw new NotificationError('凭据已撤销，请重新选择')
      return publish(incoming, false, targets)
    },
  }
}
