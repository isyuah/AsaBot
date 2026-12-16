import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { App } from '../app.ts'
import { scheduleTimeout } from '../dispatch/timer.ts'
import { dispatchContext } from '../dispatch/trace.ts'
import { targetSchema } from '../target.ts'
import { abortable } from '../utils/abort.ts'
import { parseDuration } from '../utils/duration.ts'
import {
  type BusinessEvent,
  type BusinessEventDefinition,
  BusinessEventError,
  type BusinessEventOptions,
  type BusinessEventResult,
  type BusinessEvents,
  type BusinessSubscriptionOptions,
  eventPayload,
  freezeData,
} from './business-event.ts'
import { pluginExecution } from './execution.ts'

interface Subscription {
  owner: string
  lifetime: AbortSignal
  signal: AbortSignal
  definition: BusinessEventDefinition
  scope: BusinessSubscriptionOptions['scope']
  timeout: number
  invoke(event: BusinessEvent, signal: AbortSignal): unknown
}

interface Chain {
  event: BusinessEvent
  names: readonly string[]
  signal: AbortSignal
}

export class BusinessEventBus {
  private readonly app: App
  private readonly shutdown: AbortSignal
  private readonly subscriptions = new Map<string, Set<Subscription>>()
  private readonly chain = new AsyncLocalStorage<Chain | undefined>()

  constructor(app: App, shutdown: AbortSignal) {
    this.app = app
    this.shutdown = shutdown
  }

  /** Scheduled work starts a fresh event tree even when queued inside a listener. */
  runDetached<T>(work: () => T): T {
    return this.chain.run(undefined, () => dispatchContext.run(undefined, work))
  }

  bind(owner: string, lifetime: AbortSignal): BusinessEvents {
    return {
      on: <D extends BusinessEventDefinition>(
        definition: D,
        listener: (event: BusinessEvent<D>, signal: AbortSignal) => unknown,
        options: BusinessSubscriptionOptions = {},
      ) => {
        lifetime.throwIfAborted()
        const controller = new AbortController()
        const entry: Subscription = {
          owner,
          lifetime,
          definition,
          scope: options.scope ?? 'all',
          signal: controller.signal,
          timeout: parseDuration(options.timeout ?? this.app.config.dispatch.handlerTimeout),
          invoke: (event, signal) => listener(event as BusinessEvent<D>, signal),
        }
        const bucket = this.subscriptions.get(definition.name) ?? new Set<Subscription>()
        this.subscriptions.set(definition.name, bucket)
        bucket.add(entry)
        const dispose = () => {
          if (!bucket.delete(entry)) return
          if (!bucket.size) this.subscriptions.delete(definition.name)
          lifetime.removeEventListener('abort', dispose)
          controller.abort(new DOMException('业务事件订阅已注销', 'AbortError'))
        }
        lifetime.addEventListener('abort', dispose, { once: true })
        return dispose
      },
      emit: (definition, data, options) => this.emit(owner, lifetime, definition, data, options),
    }
  }

  private enabled(owner: string, target: BusinessEvent['target']): boolean {
    return (
      !target ||
      this.app.plugins.isEnabledFor(owner, {
        platform: target.platform,
        selfId: target.selfId,
        ...(target.type === 'group' ? { groupId: target.id } : {}),
      })
    )
  }

  private async emit(
    owner: string,
    lifetime: AbortSignal,
    definition: BusinessEventDefinition,
    data: unknown,
    options: BusinessEventOptions = {},
  ) {
    const { name } = definition
    if (
      !name.startsWith(`${owner}.`) ||
      lifetime.aborted ||
      this.app.plugins.lifecycleSignal(owner) !== lifetime
    )
      throw new BusinessEventError('业务事件必须由已激活的所属插件发布')
    const parent = this.chain.getStore()
    const names = parent?.names ?? []
    if (names.length >= 16 || names.includes(name))
      throw new BusinessEventError(`业务事件递归或嵌套过深 ${name}`)
    const context = dispatchContext.getStore()
    const dispatch = context?.active.value ? context : undefined
    if (options.target !== undefined && (dispatch || parent))
      throw new BusinessEventError('当前事件已绑定作用域')
    const source = parent?.event.target ?? dispatch?.target
    const requested = options.target ?? source
    const parsed = requested === undefined ? undefined : targetSchema.safeParse(requested)
    if (parsed && (!parsed.success || !parsed.data.selfId))
      throw new BusinessEventError('目标需要指定机器人账号')
    const target =
      parsed?.success && parsed.data.selfId ? { ...parsed.data, selfId: parsed.data.selfId } : undefined
    if (!this.enabled(owner, target)) throw new BusinessEventError('发布插件在该目标已停用')
    const id = randomUUID()
    const actor = parent?.event.actor ?? dispatch?.actor
    const event: BusinessEvent = freezeData({
      id,
      name,
      sourcePlugin: owner,
      time: Date.now(),
      data: eventPayload(definition, data),
      rootEventId: parent?.event.rootEventId ?? dispatch?.eventId ?? id,
      parentEventId: parent?.event.id ?? dispatch?.eventId,
      ...(target ? { target } : {}),
      ...(actor ? { actor: { ...actor } } : {}),
    })
    const signal = AbortSignal.any(
      [this.shutdown, lifetime, options.signal, parent?.signal, dispatch?.signal].filter(
        (value): value is AbortSignal => value !== undefined,
      ),
    )
    signal.throwIfAborted()
    const entries = [...(this.subscriptions.get(name) ?? [])].filter(
      (entry) => this.app.plugins.lifecycleSignal(entry.owner) === entry.lifetime,
    )
    const activity = this.app.dispatcher.activity.begin()
    try {
      const results = await Promise.all(
        entries.map((entry) => this.deliver(entry, { event, names: [...names, name], signal })),
      )
      if (dispatch?.active.value) {
        dispatch.trace.businessEvents ??= []
        dispatch.trace.businessEvents.push({ id, name, sourcePlugin: owner, results })
      }
      return { id, name, results }
    } finally {
      activity.finish()
    }
  }

  private async deliver(entry: Subscription, chain: Chain): Promise<BusinessEventResult> {
    const { event } = chain
    const plugin = entry.owner
    const started = performance.now()
    const result = (status: BusinessEventResult['status'], error?: string): BusinessEventResult => ({
      plugin,
      status,
      duration: performance.now() - started,
      ...(error ? { error } : {}),
    })
    if (
      (entry.scope === 'global' && event.target) ||
      (entry.scope === 'target' && !event.target) ||
      !this.enabled(plugin, event.target)
    )
      return result('skipped')
    const timeout = new AbortController()
    const cancel = scheduleTimeout(entry.timeout, () =>
      timeout.abort(new DOMException('业务事件监听器超时', 'TimeoutError')),
    )
    const signal = AbortSignal.any([chain.signal, entry.signal, timeout.signal])
    const current = dispatchContext.getStore()
    try {
      if (signal.aborted) return result('cancelled')
      const work = Promise.resolve().then(() => {
        signal.throwIfAborted()
        eventPayload(entry.definition, event.data)
        return pluginExecution.run(plugin, () =>
          dispatchContext.run(
            current?.active.value ? { ...current, plugin, signal, parent: current } : undefined,
            () => this.chain.run({ ...chain, signal }, () => entry.invoke(event, signal)),
          ),
        )
      })
      await abortable(work, signal)
      return result('handled')
    } catch (error) {
      if (signal.aborted) return result(timeout.signal.aborted ? 'timeout' : 'cancelled')
      const reason =
        error instanceof BusinessEventError ? '业务事件契约或上下文无效' : '业务事件监听器执行失败'
      this.app.logger.error(
        {
          err: new BusinessEventError(reason),
          plugin,
          event: event.name,
          eventId: event.id,
          sourcePlugin: event.sourcePlugin,
        },
        reason,
      )
      return result('failed', reason)
    } finally {
      cancel()
    }
  }
}
