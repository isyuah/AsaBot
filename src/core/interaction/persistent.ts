import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { Logger } from 'pino'
import { type Bot, type SendResult, sendTo } from '../bot.ts'
import { DeliveryError } from '../delivery.ts'
import type { ActivityTracker } from '../dispatch/activity.ts'
import { scheduleTimeout } from '../dispatch/timer.ts'
import { PluginError } from '../errors.ts'
import { createSession, interactionProviderFor } from '../event/session.ts'
import type { Session } from '../event/types.ts'
import type { ActorIdentity } from '../identity.ts'
import type { Sendable } from '../message/index.ts'
import { pluginExecution } from '../plugin/execution.ts'
import type { Storage } from '../storage/index.ts'
import { formatTarget, type Target, targetSchema } from '../target.ts'
import { parseDuration } from '../utils/duration.ts'
import { actionIds, pollCode, sameTarget, targetScope, textScope } from './shared.ts'
import {
  InteractionStore,
  type StoredCloseReason,
  type StoredInteraction,
  type StoredInteractionConfig,
  type StoredPollVote,
} from './store.ts'
import { choicePrompt, formFieldPrompt, menuPrompt, multiChoicePrompt, pollPrompt } from './text.ts'
import type {
  InteractionCard,
  InteractionDispatchResult,
  InteractionInput,
  InteractionProvider,
  InteractionRuntime,
  InteractionView,
  PersistentFormField,
  PersistentInteractionContext,
  PersistentInteractionEvent,
  PersistentInteractionHandle,
  PersistentInteractionHandler,
  PersistentInteractionRecord,
  PersistentTargetOptions,
  UiFormFields,
  UiMenuItem,
  UiOption,
  UiPollSnapshot,
  UiPollVote,
} from './types.ts'
import {
  ensureFormFields,
  ensureOptions,
  isCancelInput,
  parseBooleanInput,
  parseField,
  parseForm,
  resolveMultiple,
  resolveOption,
} from './validation.ts'

const defaultPersistentTimeout = 24 * 60 * 60_000
const maxPersistentTimeout = 30 * 24 * 60 * 60_000
const maxPayloadBytes = 64 * 1024

interface Registration {
  plugin: string
  name: string
  handler: PersistentInteractionHandler<unknown>
  signal: AbortSignal
  active: boolean
}

function handlerKey(plugin: string, name: string): string {
  return JSON.stringify([plugin, name])
}

function eventKeyOf(interactionId: string, eventId: string): string {
  return `${interactionId}\0${eventId}`
}

function assertSerializable(value: unknown, label: string, seen = new Set<object>()): void {
  if (value === undefined || value === null || typeof value === 'boolean' || typeof value === 'string') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${label} 包含非有限数值，无法持久化`)
    return
  }
  if (typeof value !== 'object') throw new TypeError(`${label} 包含不可序列化的值（${typeof value}）`)
  if (seen.has(value)) throw new TypeError(`${label} 包含循环引用，无法持久化`)
  const isArray = Array.isArray(value)
  if (
    !isArray &&
    Object.getPrototypeOf(value) !== Object.prototype &&
    Object.getPrototypeOf(value) !== null
  ) {
    throw new TypeError(`${label} 只能包含普通对象、数组和 JSON 基本类型`)
  }
  seen.add(value)
  if (isArray) {
    for (const item of value) assertSerializable(item, label, seen)
  } else {
    for (const entry of Object.values(value)) assertSerializable(entry, label, seen)
  }
  seen.delete(value)
}

function assertPayload(value: unknown): unknown {
  const normalized = value === undefined ? null : value
  assertSerializable(normalized, 'payload')
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > maxPayloadBytes) {
    throw new RangeError(`持久交互 payload 不能超过 ${maxPayloadBytes} 字节`)
  }
  return normalized
}

function resolveDuration(timeout: string | number | undefined): number {
  const duration = timeout === undefined ? defaultPersistentTimeout : parseDuration(timeout)
  if (duration <= 0) throw new RangeError('持久交互有效期必须大于 0')
  return Math.min(duration, maxPersistentTimeout)
}

function displayFormValue(
  field: { type: string; options?: readonly UiOption<unknown>[] },
  value: unknown,
): string {
  if (value === undefined) return '—'
  const label = (item: unknown) =>
    field.options?.find((option) => Object.is(option.value, item))?.label ?? '—'
  if (field.type === 'select') return label(value)
  if (field.type === 'multiSelect' && Array.isArray(value)) return value.map(label).join('、') || '—'
  return typeof value === 'boolean' ? (value ? '是' : '否') : String(value)
}

function formFieldView(
  name: string,
  field: PersistentFormField<unknown>,
): Extract<InteractionView, { kind: 'form' }>['fields'][number] {
  return {
    name,
    label: field.label,
    type: field.type,
    required: field.required ?? false,
    ...(field.defaultValue === undefined ? {} : { defaultValue: field.defaultValue }),
    ...(field.type === 'text' || field.type === 'number'
      ? field.placeholder === undefined
        ? {}
        : { placeholder: field.placeholder }
      : {}),
    ...(field.type === 'text' && field.multiline ? { multiline: true } : {}),
    ...(field.type === 'number' || field.type === 'multiSelect'
      ? {
          ...(field.min === undefined ? {} : { min: field.min }),
          ...(field.max === undefined ? {} : { max: field.max }),
        }
      : {}),
    ...(field.type === 'select' || field.type === 'multiSelect' ? { options: field.options } : {}),
  }
}

function acceptsTextField(field: PersistentFormField<unknown>, value: string): boolean {
  if (isCancelInput(value)) return true
  if (field.type === 'text') return !value.startsWith('/') || value.startsWith('//')
  if (field.type === 'number') return /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(value)
  if (field.type === 'boolean') return parseBooleanInput(value) !== undefined
  if (field.type === 'select')
    return (
      /^\d+$/.test(value) || field.options.some((option) => option.id === value || option.label === value)
    )
  return /^[\d\s,，、]+$/.test(value)
}

function resolveMenuItem<Value>(
  value: string,
  items: readonly UiMenuItem<Value>[],
): UiMenuItem<Value> | undefined {
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return items[Number(trimmed) - 1]
  const matches = items.filter((item) => item.id === trimmed || item.label === trimmed)
  return matches.length === 1 ? matches[0] : undefined
}

function resolveMenuState(
  rootItems: readonly UiMenuItem<unknown>[],
  stack: readonly string[],
): { items: readonly UiMenuItem<unknown>[]; path: string[] } {
  let items = rootItems
  const path: string[] = []
  for (const id of stack) {
    const found = items.find((item) => item.id === id)
    if (!found?.children?.length) break
    path.push(found.label)
    items = found.children
  }
  return { items, path }
}

function configFromView(
  view: Exclude<InteractionView, { kind: 'poll' | 'paginate' }>,
  textFallback: boolean,
  allowedUsers?: readonly string[],
): StoredInteractionConfig {
  switch (view.kind) {
    case 'confirm':
      return { kind: 'confirm' }
    case 'select':
      return { kind: 'select', options: view.options }
    case 'multiSelect':
      return { kind: 'multiSelect', options: view.options, min: view.min, max: view.max }
    case 'menu':
      return { kind: 'menu', rootItems: view.items, stack: [] }
    case 'form': {
      const fields: Extract<StoredInteractionConfig, { kind: 'form' }>['fields'] = {}
      for (const field of view.fields) {
        fields[field.name] = {
          label: field.label,
          type: field.type,
          required: field.required,
          ...(field.defaultValue === undefined ? {} : { defaultValue: field.defaultValue }),
          ...(field.placeholder === undefined ? {} : { placeholder: field.placeholder }),
          ...(field.multiline ? { multiline: true } : {}),
          ...(field.min === undefined ? {} : { min: field.min }),
          ...(field.max === undefined ? {} : { max: field.max }),
          ...(field.options === undefined ? {} : { options: field.options }),
        }
      }
      return {
        kind: 'form',
        fields,
        retries: 2,
        editable: view.fields.filter((f) => !f.disabled).map((f) => f.name),
        submittedFields: {},
        ...(textFallback
          ? {
              textMode: {
                index: 0,
                editing: false,
                ...(allowedUsers?.length === 1 ? { respondent: allowedUsers[0] } : {}),
                values: {},
              },
            }
          : {}),
      }
    }
  }
}

function buildFormPrompt(
  title: string,
  description: string | undefined,
  fields: Extract<StoredInteractionConfig, { kind: 'form' }>['fields'],
  names: string[],
  index: number,
  values: Record<string, unknown>,
  error?: string,
): string {
  const name = names[index]
  const field = name === undefined ? undefined : (fields[name] as PersistentFormField<unknown> | undefined)
  const skippable = field && (!field.required || field.defaultValue !== undefined)
  const prompt =
    field && name
      ? [
          formFieldPrompt(name, field, error),
          skippable ? '可回复“跳过”。' : '',
          index ? '回复“上一项”返回。' : '',
        ]
      : [
          ...Object.entries(fields).map(
            ([key, item], number) => `${number + 1}. ${item.label}：${displayFormValue(item, values[key])}`,
          ),
          '回复“确认”提交，回复“修改 编号”返回对应字段，或发送“取消”。',
        ]
  return [title, description, ...prompt].filter(Boolean).join('\n')
}

function textPromptForView(view: InteractionView, config: StoredInteractionConfig): string {
  switch (view.kind) {
    case 'confirm':
      return [view.title, ...(view.prompt ? [view.prompt] : []), '回复“是”或“否”，也可发送“取消”。'].join(
        '\n',
      )
    case 'select':
      return choicePrompt(view.title, view.prompt, view.options)
    case 'multiSelect':
      return multiChoicePrompt(view.title, view.prompt, view.options, view.min, view.max)
    case 'menu':
      return menuPrompt(view.title, view.path, view.items)
    case 'form': {
      if (config.kind !== 'form') return view.title
      const names = Object.keys(config.fields)
      const textMode = config.textMode ?? { index: 0, editing: false, values: {} }
      return buildFormPrompt(
        view.title,
        view.description,
        config.fields,
        names,
        textMode.index,
        textMode.values,
      )
    }
    case 'poll':
      return pollPrompt(view.snapshot)
    case 'paginate':
      return view.title
  }
}

/** 构造给适配器 InteractionProvider 使用的合法会话对象（私聊时始终以 target.id 为收件人）。 */
function syntheticSession(
  bot: Bot,
  target: Target & { selfId: string },
  creatorUserId: string,
  runtime: InteractionRuntime,
  provider?: InteractionProvider,
): Session {
  const sessionUserId = target.type === 'private' ? target.id : creatorUserId
  const base = {
    id: `asabot-restore-${randomUUID()}`,
    platform: target.platform,
    selfId: target.selfId,
    time: Date.now(),
    raw: undefined,
    bot,
    messageId: '',
    userId: sessionUserId,
    ...(target.thread === undefined ? {} : { thread: target.thread }),
    message: [],
    sender: { userId: sessionUserId, nickname: '' },
    isSuperuser: false,
    isBotAdmin: false,
    ...(provider === undefined ? {} : { interactionProvider: provider }),
  }
  const init =
    target.type === 'group'
      ? { ...base, messageType: 'group' as const, groupId: target.id }
      : { ...base, messageType: 'private' as const }
  return createSession(init, { interactions: runtime, prompt: async () => null })
}

export class PersistentInteractionManager {
  private readonly logger: Logger
  private readonly activity: ActivityTracker
  private readonly shutdown: AbortSignal
  private readonly runtime: InteractionRuntime
  private readonly currentInteraction = new AsyncLocalStorage<string>()
  private store?: InteractionStore
  private enabled: (owner: string, target: Target) => boolean = () => true
  private resolveBot: (target: Target) => Bot | undefined = () => undefined
  private runDetached: (work: () => void) => void = (work) => work()

  private readonly registrations = new Map<string, Registration>()
  private readonly active = new Map<string, StoredInteraction>()
  private readonly pendingCloses = new Map<string, StoredInteraction>()
  private readonly pollCodes = new Map<string, string>()
  private readonly userTextScopes = new Map<string, Set<string>>()
  private readonly channelTextScopes = new Map<string, Set<string>>()
  private readonly timers = new Map<string, () => void>()
  private readonly operations = new Map<string, Promise<void>>()
  private readonly pendingEvents = new Set<string>()
  private readonly inFlight = new Set<string>()
  private started = false

  constructor(logger: Logger, shutdown: AbortSignal, activity: ActivityTracker, runtime: InteractionRuntime) {
    this.logger = logger
    this.shutdown = shutdown
    this.activity = activity
    this.runtime = runtime
  }

  attachStorage(storage: Storage): void {
    this.store = new InteractionStore(storage)
  }

  setEnabledFilter(enabled: (owner: string, target: Target) => boolean): void {
    this.enabled = enabled
  }

  setBotResolver(resolve: (target: Target) => Bot | undefined): void {
    this.resolveBot = resolve
  }

  setDetachedRunner(run: (work: () => void) => void): void {
    this.runDetached = run
  }

  hasActiveCode(code: string): boolean {
    return this.pollCodes.has(code) || (this.store?.hasActiveCode(code) ?? false)
  }

  /** 启动前从 SQLite 加载活跃索引及尚未通知关闭回调的终态记录。 */
  recover(): void {
    if (!this.store) return
    this.clearMemoryIndex()
    for (const record of this.store.listActive()) {
      this.indexActive(record, record.kind !== 'poll' && record.messageId === undefined)
    }
    for (const record of this.store.listPendingCloseNotifications()) {
      this.pendingCloses.set(record.id, record)
    }
  }

  /** 连接与插件就绪后，启动过期定时器并补发未完成的过期/关闭结算回调。 */
  start(): void {
    this.started = true
    if (!this.store) return
    for (const record of [...this.active.values()]) {
      this.scheduleIfRegistered(record)
    }
    for (const record of [...this.pendingCloses.values()]) {
      this.schedulePendingClose(record)
    }
  }

  /** 停机时清理所有内存定时器，但不修改 SQLite 中的活跃状态，留待下次启动恢复。 */
  stop(): void {
    this.started = false
    for (const cancel of this.timers.values()) cancel()
    this.timers.clear()
  }

  /** 清理插件数据时同步移除该插件在内存中的持久交互索引与定时器。 */
  purgePlugin(plugin: string): void {
    for (const record of [...this.active.values()]) {
      if (record.plugin === plugin) this.removeFromIndex(record)
    }
    for (const record of [...this.pendingCloses.values()]) {
      if (record.plugin === plugin) this.pendingCloses.delete(record.id)
    }
  }

  register<Payload = unknown>(
    plugin: string,
    name: string,
    handler: PersistentInteractionHandler<Payload>,
    signal: AbortSignal,
    assertActive: () => void,
  ): PersistentInteractionHandle<Payload> {
    if (!name.trim()) throw new PluginError('持久交互处理器名称不能为空')
    const key = handlerKey(plugin, name)
    if (this.registrations.has(key)) {
      throw new PluginError(`Plugin "${plugin}" already registered persistent interaction "${name}"`)
    }
    const registration: Registration = {
      plugin,
      name,
      handler: handler as PersistentInteractionHandler<unknown>,
      signal,
      active: true,
    }
    this.registrations.set(key, registration)

    const onAbort = () => {
      registration.active = false
      if (this.registrations.get(key) === registration) this.registrations.delete(key)
      for (const record of this.active.values()) {
        if (record.plugin === plugin && record.name === name) {
          this.timers.get(record.id)?.()
          this.timers.delete(record.id)
        }
      }
    }
    if (signal.aborted) {
      onAbort()
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
      if (this.started) {
        for (const record of [...this.active.values()]) {
          if (record.plugin === plugin && record.name === name) {
            this.scheduleIfRegistered(record)
          }
        }
        for (const record of [...this.pendingCloses.values()]) {
          if (record.plugin === plugin && record.name === name) {
            this.schedulePendingClose(record)
          }
        }
      }
    }

    const ensureStore = (): InteractionStore => {
      assertActive()
      if (!this.store) throw new PluginError('持久交互存储尚未初始化')
      return this.store
    }

    return {
      confirm: (options) => {
        ensureStore()
        const view: InteractionView = {
          kind: 'confirm',
          title: options.title,
          ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
        }
        return this.create(plugin, name, 'confirm', view, { kind: 'confirm' }, options)
      },
      select: (options) => {
        ensureStore()
        ensureOptions(options.options)
        assertSerializable(options.options, 'options')
        const view: InteractionView = {
          kind: 'select',
          title: options.title,
          ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
          options: options.options,
        }
        return this.create(
          plugin,
          name,
          'select',
          view,
          { kind: 'select', options: options.options },
          options,
        )
      },
      multiSelect: (options) => {
        ensureStore()
        ensureOptions(options.options)
        assertSerializable(options.options, 'options')
        const min = options.min ?? 1
        const max = options.max ?? options.options.length
        if (
          !Number.isInteger(min) ||
          !Number.isInteger(max) ||
          min < 0 ||
          max < min ||
          max > options.options.length
        ) {
          throw new RangeError('multiSelect 的 min/max 超出选项范围')
        }
        const view: InteractionView = {
          kind: 'multiSelect',
          title: options.title,
          ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
          options: options.options,
          min,
          max,
        }
        return this.create(
          plugin,
          name,
          'multiSelect',
          view,
          { kind: 'multiSelect', options: options.options, min, max },
          options,
        )
      },
      form: (options) => {
        ensureStore()
        const retries = options.retries ?? 2
        ensureFormFields(options.fields as UiFormFields, retries)
        assertSerializable(options.fields, 'fields')
        const names = Object.keys(options.fields)
        const view: InteractionView = {
          kind: 'form',
          title: options.title,
          ...(options.description === undefined ? {} : { description: options.description }),
          fields: Object.entries(options.fields).map(([fieldName, field]) => formFieldView(fieldName, field)),
        }
        const storedFields: Extract<StoredInteractionConfig, { kind: 'form' }>['fields'] = {}
        for (const [fieldName, field] of Object.entries(options.fields)) {
          storedFields[fieldName] = {
            label: field.label,
            type: field.type,
            ...(field.required === undefined ? {} : { required: field.required }),
            ...(field.defaultValue === undefined ? {} : { defaultValue: field.defaultValue }),
            ...(field.type === 'text' || field.type === 'number'
              ? field.placeholder === undefined
                ? {}
                : { placeholder: field.placeholder }
              : {}),
            ...(field.type === 'text' && field.multiline ? { multiline: true } : {}),
            ...(field.type === 'number' || field.type === 'multiSelect'
              ? {
                  ...(field.min === undefined ? {} : { min: field.min }),
                  ...(field.max === undefined ? {} : { max: field.max }),
                }
              : {}),
            ...(field.type === 'select' || field.type === 'multiSelect' ? { options: field.options } : {}),
          }
        }
        return this.create(
          plugin,
          name,
          'form',
          view,
          { kind: 'form', fields: storedFields, retries, editable: names, submittedFields: {} },
          options,
        )
      },
      menu: (options) => {
        ensureStore()
        ensureOptions(options.items)
        assertSerializable(options.items, 'items')
        const view: InteractionView = {
          kind: 'menu',
          title: options.title,
          path: [],
          items: options.items,
        }
        return this.create(
          plugin,
          name,
          'menu',
          view,
          { kind: 'menu', rootItems: options.items, stack: [] },
          options,
        )
      },
      poll: (options) => {
        ensureStore()
        ensureOptions(options.options)
        assertSerializable(options.options, 'options')
        const config: Extract<StoredInteractionConfig, { kind: 'poll' }> = {
          kind: 'poll',
          title: options.title,
          ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
          options: options.options,
          multiple: options.multiple ?? false,
          allowChange: options.allowChange ?? false,
        }
        const provisional: InteractionView = {
          kind: 'poll',
          title: options.title,
          ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
          options: options.options,
          multiple: config.multiple,
          snapshot: {
            interactionId: '',
            code: '',
            title: options.title,
            options: options.options,
            votes: [],
            counts: options.options.map((option) => ({ id: option.id, label: option.label, count: 0 })),
            closed: false,
            endsAt: 0,
          },
        }
        return this.create(plugin, name, 'poll', provisional, config, options)
      },
      get: (id) => {
        const store = ensureStore()
        const stored = store.get(id)
        if (!stored || stored.plugin !== plugin || stored.name !== name) return undefined
        return this.toPublicRecord<Payload>(stored)
      },
      list: (filter) => {
        const store = ensureStore()
        return store
          .listByHandler(plugin, name, filter?.state)
          .map((item) => this.toPublicRecord<Payload>(item))
      },
      snapshot: (id) => {
        const store = ensureStore()
        const stored = store.get(id)
        if (!stored || stored.plugin !== plugin || stored.name !== name || stored.kind !== 'poll')
          return undefined
        return this.buildPollSnapshot(stored)
      },
      close: async (id) => {
        const store = ensureStore()
        const stored = store.get(id)
        if (!stored || stored.plugin !== plugin || stored.name !== name) return undefined
        if (stored.state !== 'active') return this.toPublicRecord<Payload>(stored)
        await this.enqueue(stored.id, () => this.finishPersistent(stored.id, 'completed', 'closed'))
        const latest = store.get(id)
        return latest ? this.toPublicRecord<Payload>(latest) : undefined
      },
      cancel: async (id) => {
        const store = ensureStore()
        const stored = store.get(id)
        if (!stored || stored.plugin !== plugin || stored.name !== name) return undefined
        if (stored.state !== 'active') return this.toPublicRecord<Payload>(stored)
        await this.enqueue(stored.id, () => this.finishPersistent(stored.id, 'cancelled', 'cancelled'))
        const latest = store.get(id)
        return latest ? this.toPublicRecord<Payload>(latest) : undefined
      },
    }
  }

  handle(input: InteractionInput): InteractionDispatchResult {
    const store = this.store
    if (!store) return false
    const record = this.active.get(input.interactionId)
    if (!record) {
      const existing = store.get(input.interactionId)
      return existing ? 'stale' : false
    }
    if (Date.now() >= record.endsAt) {
      this.enqueue(record.id, () =>
        this.finishPersistent(record.id, 'expired', 'expired', undefined, input.updateView),
      )
      return 'stale'
    }
    if (!sameTarget(record.target, input.target)) return 'handled'
    if (input.actor.platform !== record.target.platform || input.actor.selfId !== record.target.selfId) {
      return 'handled'
    }
    if (!this.isAllowed(record, input.actor.userId)) return 'handled'
    if (!this.enabled(record.plugin, input.target)) return 'handled'
    const registration = this.getRegistration(record.plugin, record.name)
    if (!registration?.active) return 'handled'

    const eventKey = eventKeyOf(record.id, input.eventId)
    if (this.pendingEvents.has(eventKey) || store.hasEvent(record.id, input.eventId)) return 'handled'

    if (record.kind === 'poll') {
      if (
        input.version < 0 ||
        input.version > record.version ||
        (input.messageId !== undefined && record.messageId && record.messageId !== input.messageId)
      ) {
        return 'handled'
      }
      if (input.action === 'close' && input.actor.userId !== record.creatorUserId) return 'handled'
      this.pendingEvents.add(eventKey)
      this.enqueue(record.id, async () => {
        try {
          await this.processPollInput(record.id, input)
        } finally {
          this.pendingEvents.delete(eventKey)
        }
      })
      return 'handled'
    }

    if (input.version !== record.version) return 'handled'
    if (input.messageId !== undefined && record.messageId && record.messageId !== input.messageId) {
      return 'handled'
    }
    if (!actionIds(record.view).some(({ id }) => id === input.action || id.startsWith(`${input.action}:`))) {
      return 'handled'
    }
    if (this.inFlight.has(record.id)) return 'handled'
    this.pendingEvents.add(eventKey)
    this.enqueue(record.id, async () => {
      try {
        await this.processInteractiveInput(record.id, input)
      } finally {
        this.pendingEvents.delete(eventKey)
      }
    })
    return 'handled'
  }

  consumeText(session: Session): { owner: string; settled: Promise<void> } | undefined {
    const store = this.store
    if (!store) return undefined

    const pollMatch = /^(?:投票|vote)\s+([\da-f]{8})\s+([\d\s,，、]+)$/i.exec(session.text.trim())
    if (pollMatch) {
      const id = this.pollCodes.get(pollMatch[1]?.toLowerCase() ?? '')
      const record = id === undefined ? undefined : this.active.get(id)
      if (record?.kind !== 'poll' || !sameTarget(record.target, session.target)) return undefined
      if (Date.now() >= record.endsAt) {
        this.enqueue(record.id, () => this.finishPersistent(record.id, 'expired', 'expired'))
        return undefined
      }
      if (!this.enabled(record.plugin, session.target)) return undefined
      const registration = this.getRegistration(record.plugin, record.name)
      if (!registration?.active) return undefined
      if (!this.isAllowed(record, session.userId)) return undefined
      if (record.config.kind !== 'poll') return undefined
      const pollConfig = record.config

      const values = (pollMatch[2] ?? '')
        .trim()
        .split(/[\s,，、]+/)
        .filter(Boolean)
      const indexes = values.map((value) => Number(value) - 1)
      if (
        indexes.length === 0 ||
        indexes.some(
          (index) => !Number.isInteger(index) || index < 0 || index >= pollConfig.options.length,
        ) ||
        new Set(indexes).size !== indexes.length ||
        (!pollConfig.multiple && indexes.length !== 1)
      ) {
        const settled = this.sendSafe(
          record.plugin,
          record.id,
          session,
          `投票码有效，请重新回复 1-${pollConfig.options.length} 的编号。`,
        )
        return { owner: record.plugin, settled }
      }
      const eventKey = eventKeyOf(record.id, session.id)
      if (this.pendingEvents.has(eventKey) || store.hasEvent(record.id, session.id)) {
        return { owner: record.plugin, settled: Promise.resolve() }
      }
      const optionIds = indexes.map((index) => pollConfig.options[index]?.id ?? '')
      const input: InteractionInput = {
        interactionId: record.id,
        version: record.version,
        action: 'vote',
        data: optionIds,
        actor: { platform: session.platform, selfId: session.selfId, userId: session.userId },
        target: session.target,
        eventId: session.id,
      }
      this.pendingEvents.add(eventKey)
      const settled = this.enqueue(record.id, async () => {
        try {
          await this.processPollInput(record.id, input, session)
        } finally {
          this.pendingEvents.delete(eventKey)
        }
      })
      return { owner: record.plugin, settled }
    }

    const candidates = new Set<string>()
    for (const id of this.userTextScopes.get(textScope(session.target, session.userId)) ?? [])
      candidates.add(id)
    for (const id of this.channelTextScopes.get(targetScope(session.target)) ?? []) candidates.add(id)
    if (candidates.size === 0) return undefined

    for (const id of [...candidates].reverse()) {
      const record = this.active.get(id)
      // 原生卡片（存在 messageId）绝不从自由文本通道消费输入，防止群聊中普通消息误触。
      if (
        !record ||
        record.kind === 'poll' ||
        record.messageId !== undefined ||
        !sameTarget(record.target, session.target)
      )
        continue
      if (Date.now() >= record.endsAt) {
        this.enqueue(record.id, () => this.finishPersistent(record.id, 'expired', 'expired'))
        continue
      }
      if (!this.isAllowed(record, session.userId)) continue
      if (!this.enabled(record.plugin, record.target) || this.inFlight.has(record.id)) continue
      const registration = this.getRegistration(record.plugin, record.name)
      if (!registration?.active) continue

      const parsed = this.parseTextInput(record, session)
      if (!parsed) continue
      const eventKey = eventKeyOf(record.id, session.id)
      if (this.pendingEvents.has(eventKey) || store.hasEvent(record.id, session.id)) {
        return { owner: record.plugin, settled: Promise.resolve() }
      }
      this.pendingEvents.add(eventKey)
      if (parsed.kind === 'form-step') {
        const settled = this.enqueue(record.id, async () => {
          try {
            await this.processTextFormStep(record.id, session)
          } finally {
            this.pendingEvents.delete(eventKey)
          }
        })
        return { owner: record.plugin, settled }
      }
      const input: InteractionInput = {
        interactionId: record.id,
        version: record.version,
        action: parsed.action,
        ...(parsed.data === undefined ? {} : { data: parsed.data }),
        actor: { platform: session.platform, selfId: session.selfId, userId: session.userId },
        target: session.target,
        eventId: session.id,
      }
      const settled = this.enqueue(record.id, async () => {
        try {
          await this.processInteractiveInput(record.id, input, session)
        } finally {
          this.pendingEvents.delete(eventKey)
        }
      })
      return { owner: record.plugin, settled }
    }
    return undefined
  }

  private async create<Payload>(
    plugin: string,
    name: string,
    kind: StoredInteraction['kind'],
    initialView: InteractionView,
    initialConfig: StoredInteractionConfig,
    options: PersistentTargetOptions<Payload>,
  ): Promise<PersistentInteractionRecord<Payload>> {
    const store = this.store
    if (!store) throw new PluginError('持久交互存储尚未初始化')
    const payload = assertPayload(options.payload)
    const duration = resolveDuration(options.timeout)
    const now = Date.now()
    const endsAt = now + duration

    let target: Target & { selfId: string }
    let bot: Bot | undefined
    let presentSession: Session
    let provider: InteractionProvider | undefined
    let creatorUserId: string

    if ('session' in options && options.session) {
      const source = options.session
      target = { ...source.target, selfId: source.selfId }
      bot = source.bot
      presentSession = source
      provider = interactionProviderFor(source) ?? bot.interactionProvider?.()
      creatorUserId = options.creatorUserId ?? source.userId
    } else {
      const parsedTarget = targetSchema.parse(options.target)
      bot = this.resolveBot(parsedTarget)
      if (!bot) throw new DeliveryError(parsedTarget, { code: 'NO_BOT_ONLINE' })
      target = { ...parsedTarget, selfId: parsedTarget.selfId ?? bot.selfId }
      creatorUserId = options.creatorUserId ?? (target.type === 'private' ? target.id : '')
      provider = bot.interactionProvider?.()
      presentSession = syntheticSession(bot, target, creatorUserId, this.runtime, provider)
    }

    if (!this.enabled(plugin, target)) {
      throw new PluginError(`Plugin "${plugin}" is disabled for ${formatTarget(target)}`)
    }

    let id = `asabot-${randomUUID()}`
    let code: string | undefined
    if (kind === 'poll') {
      code = pollCode(id)
      while (this.hasActiveCode(code)) {
        id = `asabot-${randomUUID()}`
        code = pollCode(id)
      }
    }

    const defaultUser = target.type === 'private' ? target.id : creatorUserId
    const allowedUsers =
      options.allowedUsers !== undefined
        ? [...new Set(options.allowedUsers)]
        : kind !== 'poll' && defaultUser
          ? [defaultUser]
          : undefined

    let view = initialView
    if (view.kind === 'poll' && code) {
      view = {
        ...view,
        snapshot: {
          ...view.snapshot,
          interactionId: id,
          code,
          endsAt,
        },
      }
    }

    const canNative = Boolean(provider?.canPresent(view))
    let config = initialConfig
    if (kind === 'form' && !canNative && config.kind === 'form') {
      config = {
        ...config,
        textMode: {
          index: 0,
          editing: false,
          ...(allowedUsers?.length === 1 ? { respondent: allowedUsers[0] } : {}),
          values: {},
        },
      }
    }

    const record: StoredInteraction = {
      id,
      plugin,
      name,
      kind,
      ...(code === undefined ? {} : { code }),
      target,
      creatorUserId,
      ...(allowedUsers === undefined ? {} : { allowedUsers }),
      version: 0,
      view,
      config,
      payload,
      state: 'active',
      closeNotified: false,
      endsAt,
      createdAt: now,
      updatedAt: now,
    }

    store.create(record)
    // 只有非原生卡片的交互才进入自由文本索引；原生卡片不接受群聊自由文本误触。
    this.indexActive(record, kind !== 'poll' && !canNative)

    try {
      if (canNative && provider) {
        const card = this.cardFor(record)
        const sent = await pluginExecution.run(plugin, () => provider.present(presentSession, card))
        record.messageId = sent.messageId
        record.updatedAt = Date.now()
        store.setMessageId(record.id, sent.messageId, record.updatedAt)
        if (record.state !== 'active') {
          if (record.kind === 'poll') await this.updateCardOrText(record, true)
          else await this.closeVisual(record)
        }
      } else {
        await pluginExecution.run(plugin, () =>
          presentSession.send(textPromptForView(record.view, record.config)),
        )
      }
    } catch (error) {
      this.removeFromIndex(record)
      store.delete(record.id)
      throw error
    }

    if (this.started) this.scheduleIfRegistered(record)
    return this.toPublicRecord<Payload>(record)
  }

  private async processInteractiveInput(
    id: string,
    input: InteractionInput,
    textSession?: Session,
  ): Promise<void> {
    const store = this.store
    const record = this.active.get(id)
    if (!store || !record || record.state !== 'active') return
    if (store.hasEvent(record.id, input.eventId)) return
    if (Date.now() >= record.endsAt) {
      await this.finishPersistent(id, 'expired', 'expired', undefined, input.updateView)
      return
    }
    if (input.version !== record.version) return
    if (input.action === 'cancel') {
      store.recordEvent(record.id, record.plugin, input.eventId)
      await this.finishPersistent(id, 'cancelled', 'cancelled', input.actor, input.updateView)
      return
    }

    if (record.kind === 'menu' && record.config.kind === 'menu') {
      await this.processMenuInput(record, input, textSession)
      return
    }

    if (record.kind === 'form' && record.config.kind === 'form') {
      await this.processNativeFormInput(record, input)
      return
    }

    let value: unknown
    if (record.kind === 'confirm') {
      if (input.action === 'yes') value = true
      else if (input.action === 'no') value = false
      else return
    } else if (record.kind === 'select' && record.config.kind === 'select') {
      if (input.action !== 'select') return
      const selected = record.config.options.find((option) => option.id === input.data)
      if (!selected) return
      value = selected.value
    } else if (record.kind === 'multiSelect' && record.config.kind === 'multiSelect') {
      if (input.action !== 'submit' || !Array.isArray(input.data)) return
      const ids = input.data.map(String)
      const msConfig = record.config
      const selected = ids.map((item) => msConfig.options.find((o) => o.id === item))
      if (
        selected.some((item) => item === undefined) ||
        new Set(ids).size !== ids.length ||
        selected.length < msConfig.min ||
        selected.length > msConfig.max
      )
        return
      value = selected.map((item) => (item as UiOption<unknown>).value)
    } else {
      return
    }

    await this.dispatchSubmit(record, input, value, textSession)
  }

  private async processMenuInput(
    record: StoredInteraction,
    input: InteractionInput,
    textSession?: Session,
  ): Promise<void> {
    if (record.config.kind !== 'menu' || !this.store) return
    const currentStack = record.config.stack[0] ?? []
    if (input.action === 'back') {
      if (currentStack.length === 0) return
      const nextStack = currentStack.slice(0, -1)
      const { items, path } = resolveMenuState(record.config.rootItems, nextStack)
      const nextView: Exclude<InteractionView, { kind: 'poll' | 'paginate' }> = {
        kind: 'menu',
        title: record.view.title,
        path,
        items,
      }
      const nextConfig: StoredInteractionConfig = {
        kind: 'menu',
        rootItems: record.config.rootItems,
        stack: [nextStack],
      }
      const advanced = await this.advanceView(
        record,
        nextView,
        nextConfig,
        input.updateView,
        textSession,
        false,
      )
      if (advanced) this.store.recordEvent(record.id, record.plugin, input.eventId)
      return
    }
    if (input.action !== 'select') return
    const { items, path } = resolveMenuState(record.config.rootItems, currentStack)
    const item = items.find((candidate) => candidate.id === input.data)
    if (!item) return
    if (item.children?.length) {
      const nextStack = [...currentStack, item.id]
      const nextState = resolveMenuState(record.config.rootItems, nextStack)
      const nextView: Exclude<InteractionView, { kind: 'poll' | 'paginate' }> = {
        kind: 'menu',
        title: record.view.title,
        path: nextState.path,
        items: nextState.items,
      }
      const nextConfig: StoredInteractionConfig = {
        kind: 'menu',
        rootItems: record.config.rootItems,
        stack: [nextStack],
      }
      const advanced = await this.advanceView(
        record,
        nextView,
        nextConfig,
        input.updateView,
        textSession,
        false,
      )
      if (advanced) this.store.recordEvent(record.id, record.plugin, input.eventId)
      return
    }
    await this.dispatchSubmit(record, input, { value: item.value, path: [...path, item.label] }, textSession)
  }

  private async processNativeFormInput(record: StoredInteraction, input: InteractionInput): Promise<void> {
    if (record.config.kind !== 'form' || record.view.kind !== 'form' || !this.store) return
    if (
      input.action !== 'submit' ||
      input.data === null ||
      typeof input.data !== 'object' ||
      Array.isArray(input.data)
    )
      return
    const entries = new Map(Object.entries(input.data))
    const submittedFields: Record<string, unknown> = { ...record.config.submittedFields }
    for (const name of record.config.editable) submittedFields[name] = entries.get(name)
    const parsed = await parseForm(record.config.fields as UiFormFields, submittedFields)
    if (parsed.value) {
      await this.dispatchSubmit(record, input, parsed.value)
      return
    }
    const remainingRetries = record.config.retries - 1
    if (remainingRetries < 0) {
      this.store.recordEvent(record.id, record.plugin, input.eventId)
      await this.finishPersistent(record.id, 'cancelled', 'cancelled', input.actor, input.updateView)
      return
    }
    const nextEditable = Object.keys(parsed.errors ?? {})
    const nextFields = record.view.fields.map((field) => {
      const error = parsed.errors?.[field.name]
      const value = parsed.partial[field.name]
      return error
        ? { ...field, error, disabled: false }
        : { ...field, error: undefined, disabled: true, displayValue: displayFormValue(field, value) }
    })
    const nextView: Exclude<InteractionView, { kind: 'poll' | 'paginate' }> = {
      ...record.view,
      fields: nextFields,
    }
    const nextConfig: StoredInteractionConfig = {
      ...record.config,
      retries: remainingRetries,
      editable: nextEditable,
      submittedFields,
    }
    const advanced = await this.advanceView(record, nextView, nextConfig, input.updateView, undefined, false)
    if (advanced) this.store.recordEvent(record.id, record.plugin, input.eventId)
  }

  private async processTextFormStep(id: string, session: Session): Promise<void> {
    const store = this.store
    const record = this.active.get(id)
    if (
      !store ||
      !record ||
      record.state !== 'active' ||
      record.config.kind !== 'form' ||
      record.view.kind !== 'form'
    )
      return
    if (store.hasEvent(record.id, session.id)) return
    const textMode = record.config.textMode
    if (!textMode) return
    if (textMode.respondent && textMode.respondent !== session.userId) return
    const text = session.text.trim()
    if (isCancelInput(text)) {
      store.recordEvent(record.id, record.plugin, session.id)
      await this.finishPersistent(record.id, 'cancelled', 'cancelled', {
        platform: session.platform,
        selfId: session.selfId,
        userId: session.userId,
      })
      return
    }
    const names = Object.keys(record.config.fields)
    let { index, editing } = textMode
    const values = { ...textMode.values }
    const respondent = textMode.respondent ?? session.userId
    let retries = record.config.retries
    let error: string | undefined

    if (index > 0 && /^(?:上一项|p|back)$/i.test(text)) {
      editing = index === names.length
      index--
    } else if (index >= names.length) {
      if (parseBooleanInput(text) === true) {
        const input: InteractionInput = {
          interactionId: record.id,
          version: record.version,
          action: 'submit',
          data: values,
          actor: { platform: session.platform, selfId: session.selfId, userId: session.userId },
          target: session.target,
          eventId: session.id,
        }
        await this.dispatchSubmit(record, input, values, session)
        return
      }
      const num = Number(text.slice(2))
      if (num >= 1 && num <= names.length) {
        index = num - 1
        editing = true
      } else {
        return
      }
    } else {
      const name = names[index]
      const field = name
        ? (record.config.fields[name] as PersistentFormField<unknown> | undefined)
        : undefined
      if (!name || !field) return
      const skippable = !field.required || field.defaultValue !== undefined
      const parsed = await parseField(field, skippable && text === '跳过' ? undefined : session.text)
      if (!parsed.valid) {
        if (retries <= 0) {
          store.recordEvent(record.id, record.plugin, session.id)
          await this.finishPersistent(record.id, 'cancelled', 'cancelled', {
            platform: session.platform,
            selfId: session.selfId,
            userId: session.userId,
          })
          return
        }
        retries--
        error = parsed.message
      } else {
        values[name] = parsed.value
        index = editing ? names.length : index + 1
        editing = false
      }
    }

    const nextConfig: StoredInteractionConfig = {
      ...record.config,
      retries,
      textMode: { index, editing, respondent, values },
    }
    const prompt = buildFormPrompt(
      record.view.title,
      record.view.description,
      record.config.fields,
      names,
      index,
      values,
      error,
    )
    record.version++
    record.config = nextConfig
    record.updatedAt = Date.now()
    store.updateProgress(
      record.id,
      record.kind,
      record.version,
      record.view,
      record.config,
      undefined,
      record.updatedAt,
    )
    store.recordEvent(record.id, record.plugin, session.id)
    await this.sendSafe(record.plugin, record.id, session, prompt)
  }

  private async dispatchSubmit(
    record: StoredInteraction,
    input: InteractionInput,
    value: unknown,
    textSession?: Session,
  ): Promise<void> {
    const registration = this.getRegistration(record.plugin, record.name)
    if (!registration?.active || !this.store) return
    this.inFlight.add(record.id)
    let updatedInHandler = false
    let latestUpdateView = input.updateView
    const context: PersistentInteractionContext = {
      signal: AbortSignal.any([this.shutdown, registration.signal]),
      send: (content) => this.sendToTarget(record.plugin, record.target, content, textSession),
      update: async (nextView) => {
        if (record.state !== 'active') throw new Error(`交互已${record.state}`)
        assertSerializable(nextView, 'view')
        const nextConfig = configFromView(nextView, record.messageId === undefined, record.allowedUsers)
        const updateView = latestUpdateView
        latestUpdateView = undefined
        await this.advanceView(record, nextView, nextConfig, updateView, textSession, true)
        updatedInHandler = true
      },
    }
    try {
      const event: PersistentInteractionEvent<unknown> = {
        type: 'submit',
        interaction: this.toPublicRecord(record),
        payload: record.payload,
        actor: input.actor,
        value,
        eventId: input.eventId,
      }
      await pluginExecution.run(record.plugin, () => registration.handler(event, context))
      // 仅在回调成功完成后才写入事件去重记录，避免异常或中途退出导致重投被误跳过。
      this.store.recordEvent(record.id, record.plugin, input.eventId)
      if (!updatedInHandler && record.state === 'active') {
        await this.closeCompleted(record, latestUpdateView)
      }
    } catch (error) {
      if (!context.signal.aborted) {
        this.logger.error(
          { err: error, plugin: record.plugin, interactionId: record.id, name: record.name },
          'Persistent interaction handler failed',
        )
      }
    } finally {
      this.inFlight.delete(record.id)
    }
  }

  private async processPollInput(id: string, input: InteractionInput, textSession?: Session): Promise<void> {
    const store = this.store
    const record = this.active.get(id)
    if (!store || !record || record.state !== 'active' || record.config.kind !== 'poll') return
    if (Date.now() >= record.endsAt) {
      await this.finishPersistent(id, 'expired', 'expired', undefined, input.updateView)
      return
    }
    if (input.action === 'close') {
      if (input.actor.userId === record.creatorUserId) {
        store.recordEvent(record.id, record.plugin, input.eventId)
        await this.finishPersistent(id, 'completed', 'closed', input.actor, input.updateView)
      }
      return
    }
    if (input.action !== 'vote') return
    const pollConfig = record.config
    const ids = Array.isArray(input.data) ? input.data.map(String) : []
    const indexes = ids.map((item) => pollConfig.options.findIndex((option) => option.id === item))
    if (
      indexes.length === 0 ||
      indexes.some((index) => index < 0) ||
      new Set(indexes).size !== indexes.length ||
      (!pollConfig.multiple && indexes.length !== 1)
    )
      return

    const vote: StoredPollVote = {
      actor: input.actor,
      optionIds: ids,
      submittedAt: Date.now(),
    }
    const outcome = store.upsertVote(record.id, record.plugin, vote, pollConfig.allowChange, input.eventId)
    if (outcome === 'duplicate-event') return
    if (outcome === 'already-voted') {
      await this.sendToTarget(record.plugin, record.target, '你的投票已记录。', textSession).catch(
        (error: unknown) =>
          this.logger.debug({ err: error, interactionId: record.id }, 'Poll response could not be sent'),
      )
      return
    }

    const snapshot = this.buildPollSnapshot(record)
    const nextView: InteractionView = {
      kind: 'poll',
      title: pollConfig.title,
      ...(pollConfig.prompt === undefined ? {} : { prompt: pollConfig.prompt }),
      options: pollConfig.options,
      multiple: pollConfig.multiple,
      snapshot,
    }
    record.view = nextView
    record.updatedAt = Date.now()
    store.updateProgress(
      record.id,
      record.kind,
      record.version,
      record.view,
      record.config,
      undefined,
      record.updatedAt,
    )

    await this.updateCardOrText(record, false, input.updateView, textSession)

    const registration = this.getRegistration(record.plugin, record.name)
    if (registration?.active) {
      const context = this.readonlyContext(record, registration.signal, textSession)
      const event: PersistentInteractionEvent<unknown> = {
        type: 'vote',
        interaction: this.toPublicRecord(record),
        payload: record.payload,
        actor: input.actor,
        snapshot,
        eventId: input.eventId,
      }
      try {
        await pluginExecution.run(record.plugin, () => registration.handler(event, context))
      } catch (error) {
        if (!context.signal.aborted) {
          this.logger.error(
            { err: error, plugin: record.plugin, interactionId: record.id, name: record.name },
            'Persistent poll vote handler failed',
          )
        }
      }
    }
  }

  /**
   * 先更新界面再落盘新版本与新 kind；若渲染失败则保持旧版本/旧视图不变，避免旧按钮提前失效。
   */
  private async advanceView(
    record: StoredInteraction,
    nextView: Exclude<InteractionView, { kind: 'poll' | 'paginate' }>,
    nextConfig: StoredInteractionConfig,
    updateFromInput: InteractionInput['updateView'] | undefined,
    textSession: Session | undefined,
    throwOnError: boolean,
  ): Promise<boolean> {
    if (!this.store || record.state !== 'active') return false
    const nextVersion = record.version + 1
    const candidateCard: InteractionCard = {
      id: record.id,
      version: nextVersion,
      view: nextView,
      actions: actionIds(nextView),
      endsAt: record.endsAt,
      persistent: true,
    }

    let nextMessageId = record.messageId
    try {
      if (this.enabled(record.plugin, record.target)) {
        if (updateFromInput) {
          await pluginExecution.run(record.plugin, () => updateFromInput(candidateCard))
        } else if (record.messageId) {
          const bot = this.resolveBot(record.target)
          const provider = bot?.interactionProvider?.()
          if (!bot || !provider) throw new DeliveryError(record.target, { code: 'NO_BOT_ONLINE' })
          const session = syntheticSession(bot, record.target, record.creatorUserId, this.runtime, provider)
          const sent = await pluginExecution.run(record.plugin, () =>
            provider.update(session, record.messageId as string, candidateCard),
          )
          nextMessageId = sent.messageId
        } else {
          await this.sendToTarget(
            record.plugin,
            record.target,
            textPromptForView(nextView, nextConfig),
            textSession,
          )
        }
      }
    } catch (error) {
      if (throwOnError) throw error
      this.logger.warn(
        { err: error, interactionId: record.id },
        'Failed to update persistent interaction card',
      )
      return false
    }

    record.kind = nextView.kind
    record.version = nextVersion
    record.view = nextView
    record.config = nextConfig
    if (nextMessageId !== undefined) record.messageId = nextMessageId
    record.updatedAt = Date.now()
    this.store.updateProgress(
      record.id,
      record.kind,
      record.version,
      record.view,
      record.config,
      nextMessageId,
      record.updatedAt,
    )
    return true
  }

  private async closeCompleted(
    record: StoredInteraction,
    updateFromInput?: InteractionInput['updateView'],
  ): Promise<void> {
    if (!this.store || record.state !== 'active') return
    const updatedAt = Date.now()
    if (!this.store.finish(record.id, 'completed', { notified: true, updatedAt })) return
    record.state = 'completed'
    record.closeNotified = true
    record.updatedAt = updatedAt
    this.removeFromIndex(record)
    await this.closeVisual(record, updateFromInput)
  }

  private async finishPersistent(
    id: string,
    state: Exclude<StoredInteraction['state'], 'active'>,
    reason: StoredCloseReason,
    actor?: ActorIdentity,
    updateFromInput?: InteractionInput['updateView'],
  ): Promise<void> {
    const store = this.store
    const record = this.active.get(id)
    if (!store || !record || record.state !== 'active') return

    const updatedAt = Date.now()
    let snapshot: UiPollSnapshot<unknown> | undefined
    if (record.kind === 'poll' && record.config.kind === 'poll') {
      record.state = state
      record.version++
      snapshot = this.buildPollSnapshot(record)
      record.view = {
        kind: 'poll',
        title: record.config.title,
        ...(record.config.prompt === undefined ? {} : { prompt: record.config.prompt }),
        options: record.config.options,
        multiple: record.config.multiple,
        snapshot,
      }
      if (
        !store.finish(record.id, state, {
          reason,
          ...(actor === undefined ? {} : { actor }),
          notified: false,
          version: record.version,
          view: record.view,
          updatedAt,
        })
      )
        return
    } else {
      if (
        !store.finish(record.id, state, {
          reason,
          ...(actor === undefined ? {} : { actor }),
          notified: false,
          updatedAt,
        })
      )
        return
      record.state = state
    }
    record.closeReason = reason
    if (actor !== undefined) record.closeActor = actor
    record.closeNotified = false
    record.updatedAt = updatedAt
    this.removeFromIndex(record)
    this.pendingCloses.set(record.id, record)

    if (record.kind === 'poll' && snapshot) {
      if (this.enabled(record.plugin, record.target)) {
        if (record.messageId) {
          await this.updateCardOrText(record, true, updateFromInput)
        } else {
          await this.sendToTarget(record.plugin, record.target, `投票结束。\n${pollPrompt(snapshot)}`).catch(
            (error: unknown) =>
              this.logger.debug({ err: error, interactionId: record.id }, 'Failed to send poll final result'),
          )
        }
      }
    } else {
      await this.closeVisual(record, updateFromInput)
    }

    await this.notifyClose(record, snapshot)
  }

  private async notifyClose(
    record: StoredInteraction,
    existingSnapshot?: UiPollSnapshot<unknown>,
  ): Promise<void> {
    if (!this.store || record.closeNotified || this.shutdown.aborted) return
    const registration = this.getRegistration(record.plugin, record.name)
    if (!registration?.active) return
    const reason: StoredCloseReason =
      record.closeReason ??
      (record.state === 'expired' ? 'expired' : record.state === 'cancelled' ? 'cancelled' : 'closed')
    const snapshot = existingSnapshot ?? (record.kind === 'poll' ? this.buildPollSnapshot(record) : undefined)
    const context = this.readonlyContext(record, registration.signal)
    const event: PersistentInteractionEvent<unknown> = {
      type: 'close',
      interaction: this.toPublicRecord(record),
      payload: record.payload,
      reason,
      ...(record.closeActor === undefined ? {} : { actor: record.closeActor }),
      ...(snapshot === undefined ? {} : { snapshot }),
    }
    try {
      await pluginExecution.run(record.plugin, () => registration.handler(event, context))
      record.closeNotified = true
      this.pendingCloses.delete(record.id)
      this.store.markCloseNotified(record.id)
    } catch (error) {
      if (!context.signal.aborted) {
        this.logger.error(
          { err: error, plugin: record.plugin, interactionId: record.id, name: record.name },
          'Persistent interaction close handler failed',
        )
      }
    }
  }

  private async updateCardOrText(
    record: StoredInteraction,
    closed: boolean,
    updateFromInput?: InteractionInput['updateView'],
    textSession?: Session,
  ): Promise<void> {
    if (!this.enabled(record.plugin, record.target)) return
    const card: InteractionCard = { ...this.cardFor(record), ...(closed ? { closed: true } : {}) }
    if (updateFromInput) {
      try {
        await pluginExecution.run(record.plugin, () => updateFromInput(card))
      } catch (error) {
        this.logger.warn(
          { err: error, interactionId: record.id },
          'Failed to update persistent interaction card',
        )
      }
      return
    }
    if (record.messageId) {
      const bot = this.resolveBot(record.target)
      const provider = bot?.interactionProvider?.()
      if (bot && provider) {
        try {
          const session = syntheticSession(bot, record.target, record.creatorUserId, this.runtime, provider)
          const sent = await pluginExecution.run(record.plugin, () =>
            provider.update(session, record.messageId as string, card),
          )
          if (sent.messageId !== record.messageId) {
            record.messageId = sent.messageId
            this.store?.setMessageId(record.id, sent.messageId)
          }
        } catch (error) {
          this.logger.warn(
            { err: error, interactionId: record.id },
            'Failed to update persistent interaction card',
          )
        }
      }
      return
    }
    if (!closed) {
      await this.sendToTarget(
        record.plugin,
        record.target,
        textPromptForView(record.view, record.config),
        textSession,
      ).catch((error: unknown) =>
        this.logger.debug({ err: error, interactionId: record.id }, 'Failed to send persistent text prompt'),
      )
    }
  }

  private async closeVisual(
    record: StoredInteraction,
    updateFromInput?: InteractionInput['updateView'],
  ): Promise<void> {
    if (!record.messageId || !this.enabled(record.plugin, record.target)) return
    if (updateFromInput) {
      await pluginExecution
        .run(record.plugin, () => updateFromInput({ ...this.cardFor(record), closed: true }))
        .catch((error: unknown) =>
          this.logger.debug(
            { err: error, interactionId: record.id },
            'Failed to close persistent interaction card',
          ),
        )
      return
    }
    const bot = this.resolveBot(record.target)
    const provider = bot?.interactionProvider?.()
    if (!bot || !provider) return
    const closeCard = provider.close
    if (!closeCard) return
    const session = syntheticSession(bot, record.target, record.creatorUserId, this.runtime, provider)
    await pluginExecution
      .run(record.plugin, () => closeCard.call(provider, session, record.messageId as string))
      .catch((error: unknown) =>
        this.logger.warn(
          { err: error, interactionId: record.id },
          'Failed to close persistent interaction card',
        ),
      )
  }

  private readonlyContext(
    record: StoredInteraction,
    pluginSignal: AbortSignal,
    textSession?: Session,
  ): PersistentInteractionContext {
    return {
      signal: AbortSignal.any([this.shutdown, pluginSignal]),
      send: (content) => this.sendToTarget(record.plugin, record.target, content, textSession),
      update: async () => {
        throw new Error('仅在非投票交互的 submit 回调中支持调用 update()')
      },
    }
  }

  private async sendToTarget(
    plugin: string,
    target: Target & { selfId: string },
    content: Sendable,
    session?: Session,
  ): Promise<SendResult> {
    if (session) return pluginExecution.run(plugin, () => session.send(content))
    const bot = this.resolveBot(target)
    if (!bot) throw new DeliveryError(target, { code: 'NO_BOT_ONLINE' })
    return pluginExecution.run(plugin, () => sendTo(bot, target, content))
  }

  private async sendSafe(
    plugin: string,
    interactionId: string,
    session: Session,
    text: string,
  ): Promise<void> {
    await pluginExecution
      .run(plugin, () => session.send(text))
      .catch((error: unknown) =>
        this.logger.debug({ err: error, interactionId }, 'Persistent interaction reply could not be sent'),
      )
  }

  private cardFor(record: StoredInteraction): InteractionCard {
    return {
      id: record.id,
      version: record.version,
      view: record.view,
      actions: actionIds(record.view),
      endsAt: record.endsAt,
      persistent: true,
    }
  }

  private buildPollSnapshot(record: StoredInteraction): UiPollSnapshot<unknown> {
    if (record.config.kind !== 'poll' || !this.store) {
      throw new Error(`Interaction ${record.id} is not a poll`)
    }
    const storedVotes = this.store.listVotes(record.id)
    const optionMap = new Map(record.config.options.map((option) => [option.id, option]))
    const votes: UiPollVote<unknown>[] = storedVotes.map((vote) => ({
      actor: vote.actor,
      optionIds: vote.optionIds,
      values: vote.optionIds.map((id) => optionMap.get(id)?.value),
      submittedAt: vote.submittedAt,
    }))
    return {
      interactionId: record.id,
      code: record.code ?? pollCode(record.id),
      title: record.config.title,
      options: record.config.options,
      votes,
      counts: record.config.options.map((option) => ({
        id: option.id,
        label: option.label,
        count: votes.filter((vote) => vote.optionIds.includes(option.id)).length,
      })),
      closed: record.state !== 'active',
      endsAt: record.endsAt,
    }
  }

  private toPublicRecord<Payload>(record: StoredInteraction): PersistentInteractionRecord<Payload> {
    return {
      id: record.id,
      plugin: record.plugin,
      name: record.name,
      kind: record.kind,
      ...(record.code === undefined ? {} : { code: record.code }),
      target: record.target,
      creatorUserId: record.creatorUserId,
      ...(record.allowedUsers === undefined ? {} : { allowedUsers: [...record.allowedUsers] }),
      ...(record.messageId === undefined ? {} : { messageId: record.messageId }),
      version: record.version,
      payload: record.payload as Payload,
      state: record.state,
      endsAt: record.endsAt,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(record.kind === 'poll' ? { poll: this.buildPollSnapshot(record) } : {}),
    }
  }

  private parseTextInput(
    record: StoredInteraction,
    session: Session,
  ): { kind: 'action'; action: string; data?: unknown } | { kind: 'form-step' } | undefined {
    const text = session.text.trim()
    if (record.view.kind === 'confirm') {
      if (isCancelInput(text)) return { kind: 'action', action: 'cancel' }
      const answer = parseBooleanInput(text)
      return answer === undefined ? undefined : { kind: 'action', action: answer ? 'yes' : 'no' }
    }
    if (record.view.kind === 'select') {
      if (isCancelInput(text)) return { kind: 'action', action: 'cancel' }
      const option = resolveOption(text, record.view.options)
      return option ? { kind: 'action', action: 'select', data: option.id } : undefined
    }
    if (record.view.kind === 'multiSelect') {
      if (isCancelInput(text)) return { kind: 'action', action: 'cancel' }
      const options = resolveMultiple(text, record.view.options)
      if (options && options.length >= record.view.min && options.length <= record.view.max) {
        return { kind: 'action', action: 'submit', data: options.map((item) => item.id) }
      }
      return undefined
    }
    if (record.view.kind === 'menu') {
      if (isCancelInput(text)) return { kind: 'action', action: 'cancel' }
      if (record.view.path.length > 0 && /^(?:p|back)$/i.test(text)) return { kind: 'action', action: 'back' }
      const item = resolveMenuItem(text, record.view.items)
      return item ? { kind: 'action', action: 'select', data: item.id } : undefined
    }
    if (record.view.kind === 'form' && record.config.kind === 'form' && record.config.textMode) {
      const textMode = record.config.textMode
      if (textMode.respondent && textMode.respondent !== session.userId) return undefined
      if (isCancelInput(text)) return { kind: 'form-step' }
      const names = Object.keys(record.config.fields)
      if (textMode.index > 0 && /^(?:上一项|p|back)$/i.test(text)) return { kind: 'form-step' }
      const name = names[textMode.index]
      const field = name
        ? (record.config.fields[name] as PersistentFormField<unknown> | undefined)
        : undefined
      if (!field) {
        return parseBooleanInput(text) === true || /^修改\s*\d+$/.test(text)
          ? { kind: 'form-step' }
          : undefined
      }
      const skippable = !field.required || field.defaultValue !== undefined
      return (skippable && text === '跳过') || acceptsTextField(field, text)
        ? { kind: 'form-step' }
        : undefined
    }
    return undefined
  }

  private isAllowed(record: StoredInteraction, userId: string): boolean {
    if (!record.allowedUsers) return true
    return record.allowedUsers.includes(userId)
  }

  private getRegistration(plugin: string, name: string): Registration | undefined {
    return this.registrations.get(handlerKey(plugin, name))
  }

  private indexActive(record: StoredInteraction, textEnabled: boolean): void {
    this.active.set(record.id, record)
    if (record.kind === 'poll' && record.code) {
      this.pollCodes.set(record.code, record.id)
      return
    }
    if (!textEnabled) return
    if (record.allowedUsers && record.allowedUsers.length > 0) {
      for (const userId of record.allowedUsers) {
        const key = textScope(record.target, userId)
        let ids = this.userTextScopes.get(key)
        if (!ids) {
          ids = new Set()
          this.userTextScopes.set(key, ids)
        }
        ids.add(record.id)
      }
    } else {
      const key = targetScope(record.target)
      let ids = this.channelTextScopes.get(key)
      if (!ids) {
        ids = new Set()
        this.channelTextScopes.set(key, ids)
      }
      ids.add(record.id)
    }
  }

  private removeFromIndex(record: StoredInteraction): void {
    this.active.delete(record.id)
    this.timers.get(record.id)?.()
    this.timers.delete(record.id)
    if (record.code && this.pollCodes.get(record.code) === record.id) {
      this.pollCodes.delete(record.code)
    }
    if (record.allowedUsers && record.allowedUsers.length > 0) {
      for (const userId of record.allowedUsers) {
        const key = textScope(record.target, userId)
        const ids = this.userTextScopes.get(key)
        ids?.delete(record.id)
        if (ids?.size === 0) this.userTextScopes.delete(key)
      }
    } else {
      const key = targetScope(record.target)
      const ids = this.channelTextScopes.get(key)
      ids?.delete(record.id)
      if (ids?.size === 0) this.channelTextScopes.delete(key)
    }
  }

  private clearMemoryIndex(): void {
    for (const cancel of this.timers.values()) cancel()
    this.timers.clear()
    this.active.clear()
    this.pendingCloses.clear()
    this.pollCodes.clear()
    this.userTextScopes.clear()
    this.channelTextScopes.clear()
    this.pendingEvents.clear()
  }

  private scheduleIfRegistered(record: StoredInteraction): void {
    if (record.state !== 'active' || this.shutdown.aborted) return
    const registration = this.getRegistration(record.plugin, record.name)
    if (!registration?.active) return
    this.timers.get(record.id)?.()
    const delay = record.endsAt - Date.now()
    if (delay <= 0) {
      this.timers.delete(record.id)
      this.runDetached(() => {
        void this.enqueue(record.id, () => this.finishPersistent(record.id, 'expired', 'expired'))
      })
      return
    }
    const cancel = scheduleTimeout(delay, () => {
      this.timers.delete(record.id)
      this.runDetached(() => {
        void this.enqueue(record.id, () => this.finishPersistent(record.id, 'expired', 'expired'))
      })
    })
    this.timers.set(record.id, cancel)
  }

  private schedulePendingClose(record: StoredInteraction): void {
    if (record.closeNotified || this.shutdown.aborted) return
    const registration = this.getRegistration(record.plugin, record.name)
    if (!registration?.active) return
    this.runDetached(() => {
      void this.enqueue(record.id, () => this.notifyClose(record))
    })
  }

  private enqueue(id: string, work: () => Promise<void>): Promise<void> {
    // 同一交互回调内重入（如在 submit/vote 回调里调用 await handle.close(id) / cancel(id)）时直接执行，避免自死锁。
    if (this.currentInteraction.getStore() === id) return work()
    const previous = this.operations.get(id) ?? Promise.resolve()
    const next = this.trackWork(
      previous
        .then(() => this.currentInteraction.run(id, work))
        .catch((error: unknown) => {
          this.logger.warn({ err: error, interactionId: id }, 'Persistent interaction operation failed')
        }),
    )
    const wrapped = next.finally(() => {
      if (this.operations.get(id) === wrapped) this.operations.delete(id)
    })
    this.operations.set(id, wrapped)
    return wrapped
  }

  private trackWork<T>(work: Promise<T>): Promise<T> {
    const activity = this.activity.begin()
    return work.finally(() => activity.finish())
  }
}
