import { isDeepStrictEqual } from 'node:util'
import type { z } from 'zod'
import type { Disposer } from '../dispatch/types.ts'
import type { Target } from '../target.ts'

export class BusinessEventError extends Error {
  override name = 'BusinessEventError'
}

export interface BusinessEventDefinition<Name extends string = string, Schema extends z.ZodType = z.ZodType> {
  readonly name: Name
  readonly schema: Schema
}

export function defineBusinessEvent<const Name extends string, Schema extends z.ZodType>(
  name: Name,
  schema: Schema,
): BusinessEventDefinition<Name, Schema> {
  if (!/^[a-z0-9][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+\.v[1-9]\d*$/.test(name))
    throw new BusinessEventError('业务事件名应为 插件名.动作.v主版本')
  return Object.freeze({ name, schema })
}

type Immutable<T> = T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T

export interface BusinessEvent<D extends BusinessEventDefinition = BusinessEventDefinition> {
  readonly id: string
  readonly name: D['name']
  readonly sourcePlugin: string
  readonly time: number
  readonly rootEventId: string
  readonly parentEventId?: string
  readonly target?: Immutable<Target & { selfId: string }>
  readonly actor?: { readonly platform: string; readonly selfId: string; readonly userId: string }
  readonly data: Immutable<z.output<D['schema']>>
}

export interface BusinessEventOptions {
  target?: Target | string
  signal?: AbortSignal
}

export interface BusinessSubscriptionOptions {
  timeout?: number | string
  scope?: 'all' | 'global' | 'target'
}

export interface BusinessEventResult {
  plugin: string
  status: 'handled' | 'skipped' | 'failed' | 'timeout' | 'cancelled'
  duration: number
  error?: string
}

export interface BusinessEventReport {
  id: string
  name: string
  results: readonly BusinessEventResult[]
}

export interface BusinessEvents {
  on<D extends BusinessEventDefinition>(
    definition: D,
    listener: (event: BusinessEvent<NoInfer<D>>, signal: AbortSignal) => unknown,
    options?: BusinessSubscriptionOptions,
  ): Disposer
  emit<D extends BusinessEventDefinition>(
    definition: D,
    data: NoInfer<z.input<D['schema']>>,
    options?: BusinessEventOptions,
  ): Promise<BusinessEventReport>
}

// Only plain, losslessly serializable values cross the plugin boundary.
function checkJson(value: unknown, ancestors: Set<object>): void {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return
  if (typeof value !== 'object' || ancestors.has(value))
    throw new BusinessEventError('事件载荷必须是无环的 JSON 数据')
  const array = Array.isArray(value)
  if (!array && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    throw new BusinessEventError('事件载荷只允许普通对象和数组')
  ancestors.add(value)
  if (array && value.length !== Object.keys(value).length)
    throw new BusinessEventError('事件数组存在空位或额外属性')
  for (const key of Reflect.ownKeys(value)) {
    if (array && key === 'length') continue
    const property = Object.getOwnPropertyDescriptor(value, key)
    if (
      typeof key !== 'string' ||
      !property?.enumerable ||
      !('value' in property) ||
      /^(?:password|token|access[_-]?token|api[_-]?key|secret|private[_-]?key|credentials?)$/i.test(key)
    )
      throw new BusinessEventError('事件载荷含凭据或非 JSON 属性')
    checkJson(property.value, ancestors)
  }
  ancestors.delete(value)
}

export function freezeData<T>(value: T): Immutable<T> {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeData(child)
    Object.freeze(value)
  }
  return value as Immutable<T>
}

export function eventPayload(definition: BusinessEventDefinition, data: unknown): unknown {
  try {
    checkJson(data, new Set())
    const copy: unknown = JSON.parse(JSON.stringify(data))
    const result = definition.schema.safeParse(copy)
    if (!result.success || !isDeepStrictEqual(data, result.data))
      throw new BusinessEventError('事件数据与契约不一致，契约只能校验，不能转换数据')
    return freezeData(copy)
  } catch (error) {
    if (error instanceof BusinessEventError) throw error
    throw new BusinessEventError('业务事件数据校验失败')
  }
}
