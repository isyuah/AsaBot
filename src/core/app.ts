import type { AddressInfo } from 'node:net'
import type { Hono } from 'hono'
import type { Logger } from 'pino'
import type {
  Adapter,
  AdapterHost,
  BotInfo,
  OutgoingMessage,
  PreparedOutgoing,
  UpgradeHandler,
} from './adapter.ts'
import { type Bot, BotRegistry, type SendResult, sendTo } from './bot.ts'
import { BotAccounts, type BotBinding } from './bot-accounts.ts'
import { BotPolicies } from './bot-policies.ts'
import type { Config } from './config/schema.ts'
import { Connections } from './connections.ts'
import { DeliveryError } from './delivery.ts'
import { type ApiCall, ApiInterceptors } from './dispatch/api.ts'
import { Dispatcher } from './dispatch/dispatcher.ts'
import { OutgoingHooks } from './dispatch/outgoing.ts'
import { MessageStats } from './dispatch/stats.ts'
import { dispatchContext } from './dispatch/trace.ts'
import type { DispatchEvent } from './dispatch/types.ts'
import { PluginError } from './errors.ts'
import type {
  AnyEvent,
  EventMap,
  KnownEventMap,
  MetaEvent,
  NoticeEvent,
  PlatformNoticeEvent,
  RequestEvent,
  Session,
  SessionServices,
} from './event/index.ts'
import type { ActorIdentity } from './identity.ts'
import type { InteractionDispatchResult, InteractionInput } from './interaction/types.ts'
import { logger as defaultLogger } from './logger.ts'
import type { Sendable } from './message/index.ts'
import { lowerMessage } from './message/lower.ts'
import { BusinessEventBus } from './plugin/business-events.ts'
import { pluginExecution } from './plugin/execution.ts'
import { PluginManager } from './plugin/manager.ts'
import type { PackageOptions } from './plugin/packages.ts'
import { TaskService } from './plugin/tasks.ts'
import type { PanelPage, PluginStateEvent } from './plugin/types.ts'
import { Storage } from './storage/index.ts'
import { type Target, targetSchema } from './target.ts'

type AppState = 'created' | 'running' | 'stopped'
export interface ServerService {
  start(): Promise<void>
  stop(): Promise<void>
  address(): AddressInfo | null
}
type Listener = (event: DispatchEvent) => unknown | Promise<unknown>
type PublicListener =
  | Listener
  | ((event: Session) => unknown | Promise<unknown>)
  | ((event: NoticeEvent) => unknown | Promise<unknown>)
  | ((event: PlatformNoticeEvent) => unknown | Promise<unknown>)
  | ((event: RequestEvent) => unknown | Promise<unknown>)
  | ((event: MetaEvent) => unknown | Promise<unknown>)
  | ((event: PluginStateEvent) => unknown | Promise<unknown>)

class CoreEvents {
  private readonly dispatcher: Dispatcher
  constructor(dispatcher: Dispatcher) {
    this.dispatcher = dispatcher
  }

  on<K extends keyof KnownEventMap>(
    name: K,
    listener: (event: EventMap[K]) => unknown | Promise<unknown>,
  ): () => void
  on(name: 'plugin.state', listener: (event: PluginStateEvent) => unknown | Promise<unknown>): () => void
  on(
    name: `notice.${string}`,
    listener: (event: PlatformNoticeEvent) => unknown | Promise<unknown>,
  ): () => void
  on(name: `request.${string}`, listener: (event: RequestEvent) => unknown | Promise<unknown>): () => void
  on(name: `meta.${string}`, listener: (event: MetaEvent) => unknown | Promise<unknown>): () => void
  on(name: string, listener: Listener): () => void
  on(name: string, listener: PublicListener): () => void {
    return this.dispatcher.on({ owner: 'core' }, name, listener as Listener)
  }

  emit(event: DispatchEvent): Promise<void> {
    return this.dispatcher.dispatch(event)
  }
}

/** 组装适配器、插件、分发器和存储的应用实例；通过 start 和 stop 管理生命周期。 */
export class App implements AdapterHost {
  readonly config: Config
  readonly logger: Logger
  readonly dispatcher: Dispatcher
  readonly outgoing: OutgoingHooks
  readonly apiInterceptors = new ApiInterceptors()
  readonly tasks: TaskService
  readonly businessEvents: BusinessEventBus
  readonly sessionServices: SessionServices
  readonly events: CoreEvents
  readonly connections: Connections
  readonly bots = new BotRegistry()
  readonly botAccounts: BotAccounts
  readonly policies: BotPolicies
  readonly storage: Storage
  readonly plugins: PluginManager
  readonly stats: MessageStats
  readonly startedAt = Date.now()
  readonly configPath?: string
  setupCode?: string
  server?: ServerService
  private serverFactory?: () => ServerService
  private serverStarting?: Promise<void>
  private readonly adapters: Adapter[] = []
  private readonly botInfo = new WeakMap<Bot, BotInfo>()
  private readonly upgrades = new Map<string, UpgradeHandler>()
  private readonly untrackedBots = new WeakSet<Bot>()
  private readonly routes = new Map<string, Hono>()
  private readonly panelRoutes = new Map<string, Hono>()
  private readonly panelPages = new Map<string, PanelPage>()
  private readonly panelSubscribers = new Set<
    (event: { plugin: string; topic: string; data: unknown }) => void
  >()
  private readonly dispatchSubscribers = new Set<(event: DispatchEvent) => void>()
  private readonly shutdown = new AbortController()
  private state: AppState = 'created'

  constructor(
    config: Config,
    logger: Logger = defaultLogger,
    options: { configPath?: string; packages?: PackageOptions; setupCode?: string } = {},
  ) {
    this.config = config
    this.connections = new Connections(this)
    this.configPath = options.configPath
    this.setupCode = options.setupCode
    this.logger = logger
    this.stats = new MessageStats(config.timezone)
    this.dispatcher = new Dispatcher(config, logger, this.shutdown.signal)
    this.outgoing = new OutgoingHooks(logger)
    this.sessionServices = this.dispatcher
    this.events = new CoreEvents(this.dispatcher)
    this.storage = new Storage(config.dataDir, logger)
    this.botAccounts = new BotAccounts(this.storage)
    this.policies = new BotPolicies(this.storage)
    this.apiInterceptors.check = (call) => {
      const owner = pluginExecution.getStore() ?? dispatchContext.getStore()?.plugin
      if (owner && !this.plugins.isEnabledOnBot(owner, call.bot))
        throw new PluginError(`Plugin "${owner}" is disabled for ${call.bot.platform}:${call.bot.selfId}`)
    }
    this.apiInterceptors.enabled = (owner, bot) => this.plugins.isEnabledOnBot(owner, bot)
    this.outgoing.enabled = (owner, input) =>
      this.plugins.isEnabledFor(owner, {
        platform: input.bot.platform,
        selfId: input.bot.selfId,
        ...(input.target.type === 'group' ? { groupId: input.target.id } : {}),
      })
    this.businessEvents = new BusinessEventBus(this, this.shutdown.signal)
    this.tasks = new TaskService(
      this.storage,
      config,
      logger,
      (plugin, target) =>
        !target ||
        this.plugins.isEnabledFor(plugin, {
          platform: target.platform,
          selfId: target.selfId,
          ...(target.type === 'group' ? { groupId: target.id } : {}),
        }),
      (work) => this.businessEvents.runDetached(work),
    )
    this.plugins = new PluginManager(this, options.configPath, options.packages)
    this.dispatcher.interactions.attachStorage(this.storage)
    this.dispatcher.interactions.setBotResolver((target) =>
      this.bots
        .list()
        .find(
          (item) =>
            item.status === 'online' &&
            item.platform === target.platform &&
            (target.selfId === undefined || item.selfId === target.selfId),
        ),
    )
    this.dispatcher.interactions.setDetachedRunner((work) => this.businessEvents.runDetached(work))
    this.dispatcher.interactions.setPluginSignalResolver((owner) => this.plugins.lifecycleSignal(owner))
    this.dispatcher.interactions.setEnabledFilter((owner, target) => {
      if (!target.selfId) return false
      return this.plugins.isEnabledFor(owner, {
        platform: target.platform,
        selfId: target.selfId,
        ...(target.type === 'group' ? { groupId: target.id } : {}),
      })
    })
    this.dispatcher.accessFilter = (event) => this.storage.allows(event)
    this.dispatcher.isEnabledFor = (owner, event) => this.plugins.isEnabledFor(owner, event)
    this.dispatcher.isCommandEnabledFor = (path, groupKey) =>
      this.storage.isCommandGroupEnabled(path, groupKey)
    this.dispatcher.onDispatch = (event) => {
      if (!event.bot || !this.untrackedBots.has(event.bot)) {
        if (event.kind === 'message') this.stats.record('received')
        else if (event.name === 'bot.message.sent') this.stats.record('sent')
      }
      for (const subscriber of this.dispatchSubscribers) {
        try {
          subscriber(event)
        } catch (error) {
          this.logger.error(
            { err: error, event: event.name, eventId: event.id },
            'Dispatch subscriber failed',
          )
        }
      }
    }
  }

  useServer(server: ServerService): void {
    if (this.state !== 'created' || this.server) throw new Error('Server must be configured before start')
    this.server = server
  }

  configureServer(factory: () => ServerService): void {
    if (this.state !== 'created' || this.serverFactory)
      throw new Error('Server must be configured before start')
    this.serverFactory = factory
  }

  private async startServerIfNeeded(): Promise<void> {
    if (
      !this.server &&
      this.serverFactory &&
      (this.hasUpgrades || this.config.server.panelPassword || this.config.server.apiToken || this.setupCode)
    ) {
      this.server = this.serverFactory()
    }
    if (this.server) {
      this.serverStarting ??= this.server.start()
      await this.serverStarting
    }
  }

  subscribeDispatch(subscriber: (event: DispatchEvent) => void): () => void {
    this.dispatchSubscribers.add(subscriber)
    return () => this.dispatchSubscribers.delete(subscriber)
  }

  get ignoreSelf(): boolean {
    return this.config.dispatch.ignoreSelf
  }

  setBotInfo(bot: Bot, info: BotInfo): void {
    this.botInfo.set(bot, info)
    if (this.getBot(bot.platform, bot.selfId) === bot) this.botAccounts.record(bot, info)
  }

  getBotInfo(bot: Bot): BotInfo | undefined {
    return this.botInfo.get(bot)
  }

  registerUpgrade(path: string, handler: UpgradeHandler): () => void {
    if (this.upgrades.has(path)) throw new Error(`WebSocket upgrade path already registered: ${path}`)
    this.upgrades.set(path, handler)
    if (this.state === 'running') {
      queueMicrotask(() => {
        if (this.state !== 'running') return
        void this.startServerIfNeeded().catch((error: unknown) => {
          this.logger.error({ err: error }, 'Failed to start HTTP server')
        })
      })
    }
    return () => {
      if (this.upgrades.get(path) === handler) this.upgrades.delete(path)
    }
  }

  getUpgrade(path: string): UpgradeHandler | undefined {
    return this.upgrades.get(path)
  }

  get hasUpgrades(): boolean {
    return this.upgrades.size > 0
  }

  excludeBotFromStats(bot: Bot): void {
    this.untrackedBots.add(bot)
  }

  setPluginRoute(name: string, route: Hono): () => void {
    this.routes.set(name, route)
    return () => {
      if (this.routes.get(name) === route) this.routes.delete(name)
    }
  }

  getPluginRoute(name: string): Hono | undefined {
    return this.routes.get(name)
  }

  setPanelRoute(name: string, route: Hono): () => void {
    this.panelRoutes.set(name, route)
    return () => {
      if (this.panelRoutes.get(name) === route) this.panelRoutes.delete(name)
    }
  }

  getPanelRoute(name: string): Hono | undefined {
    return this.panelRoutes.get(name)
  }

  setPanelPage(name: string, page: PanelPage): () => void {
    if (this.panelPages.has(name)) throw new Error(`Plugin "${name}" already has a panel page`)
    this.panelPages.set(name, page)
    return () => {
      if (this.panelPages.get(name) === page) this.panelPages.delete(name)
    }
  }

  getPanelPage(name: string): PanelPage | undefined {
    return this.panelPages.get(name)
  }

  subscribePanelEvents(
    subscriber: (event: { plugin: string; topic: string; data: unknown }) => void,
  ): () => void {
    this.panelSubscribers.add(subscriber)
    return () => this.panelSubscribers.delete(subscriber)
  }

  pushPanelEvent(plugin: string, topic: string, data: unknown): void {
    for (const subscriber of this.panelSubscribers) {
      try {
        subscriber({ plugin, topic, data })
      } catch (error) {
        this.logger.error({ err: error, plugin, topic }, 'Panel event subscriber failed')
      }
    }
  }

  useAdapter(adapter: Adapter): void {
    if (this.state === 'stopped') {
      throw new Error('Cannot add an adapter to a stopped App')
    }
    this.adapters.push(adapter)
    if (this.state === 'running') {
      void adapter.start().catch((error: unknown) => {
        this.logger.error({ err: error, platform: adapter.platform }, 'Failed to start adapter')
      })
    }
  }

  emit(event: AnyEvent): Promise<void> {
    if (this.state === 'stopped') return Promise.resolve()
    if (event.name === 'bot.online' && this.getBot(event.platform, event.selfId) === event.bot)
      this.botAccounts.record(event.bot, this.getBotInfo(event.bot), event.time)
    return this.dispatcher.dispatch(event).catch((error: unknown) => {
      this.logger.error({ err: error, event: event.name, eventId: event.id }, 'Event dispatch failed')
    })
  }

  emitPluginState(event: PluginStateEvent): void {
    void this.dispatcher.dispatch(event).catch((error: unknown) => {
      this.logger.error({ err: error, event: event.name, eventId: event.id }, 'Event dispatch failed')
    })
  }

  whenIdle(): Promise<void> {
    return this.dispatcher.whenIdle()
  }

  canProgressOutgoing(input: OutgoingMessage): boolean {
    return this.outgoing.canProgress(input)
  }

  interaction(input: InteractionInput): InteractionDispatchResult {
    if (
      !this.storage.allows({
        ...input.actor,
        groupId: input.target.type === 'group' ? input.target.id : undefined,
      })
    )
      return 'stale'
    return this.dispatcher.interactions.handle(input)
  }

  async prepareOutgoing(input: OutgoingMessage): Promise<PreparedOutgoing> {
    input.signal?.throwIfAborted()
    const prepared = await this.outgoing.prepare(input)
    input.signal?.throwIfAborted()
    if (Array.isArray(prepared)) return lowerMessage(input.bot, prepared, this.logger)
    input.signal?.throwIfAborted()
    return { sent: await this.outgoing.deliver(prepared) }
  }

  invokeApi(call: ApiCall, execute: (args: unknown[]) => Promise<unknown>): Promise<unknown> {
    return this.apiInterceptors.invoke(call, execute)
  }

  registerBot(bot: Bot, binding?: BotBinding): void {
    this.policies.enroll(bot, () => this.plugins.defaultsForNewBot())
    this.bots.register(bot)
    this.apiInterceptors.wrap(bot)
    this.botAccounts.record(bot, this.getBotInfo(bot), bot.status === 'online' ? Date.now() : undefined)
    this.botAccounts.bind(bot, binding)
  }

  unregisterBot(bot: Bot): void {
    this.bots.unregister(bot)
  }

  isSuperuser(actor: ActorIdentity): boolean {
    return this.config.superusers.some(
      (entry) =>
        entry.platform === actor.platform && entry.selfId === actor.selfId && entry.userId === actor.userId,
    )
  }

  isBotAdmin(actor: ActorIdentity): boolean {
    return this.isSuperuser(actor) || this.policies.isAdmin(actor)
  }

  getBot(platform: string, selfId: string): Bot | undefined {
    return this.bots.get(platform, selfId)
  }

  async send(target: Target | string, content: Sendable): Promise<SendResult> {
    const destination = targetSchema.parse(target)
    const bot = this.bots
      .list()
      .find(
        (item) =>
          item.status === 'online' &&
          item.platform === destination.platform &&
          (destination.selfId === undefined || item.selfId === destination.selfId),
      )
    if (!bot) throw new DeliveryError(destination, { code: 'NO_BOT_ONLINE' })
    return sendTo(bot, destination, content)
  }

  get status(): AppState {
    return this.state
  }

  async start(): Promise<void> {
    if (this.state === 'running') {
      return
    }
    if (this.state === 'stopped') {
      throw new Error('A stopped App cannot be restarted')
    }

    this.storage.open()
    this.policies.load()
    try {
      this.tasks.recover()
      this.dispatcher.interactions.recover()
      await this.plugins.start()
      this.policies.captureExistingDefaults(this.plugins.list().map(({ name }) => name))
    } catch (error) {
      await this.plugins.stop()
      this.tasks.stop()
      this.storage.close()
      throw error
    }
    this.state = 'running'
    await this.connections.start()
    for (const adapter of this.adapters) {
      try {
        await adapter.start()
      } catch (error) {
        this.logger.error({ err: error, platform: adapter.platform }, 'Failed to start adapter')
      }
    }
    try {
      await this.startServerIfNeeded()
      await this.plugins.watch()
      this.tasks.start()
      this.dispatcher.interactions.startPersistent()
    } catch (error) {
      await this.stop()
      throw error
    }
    this.logger.info({ dataDir: this.config.dataDir }, 'AsaBot started')
  }

  async stop(): Promise<void> {
    if (this.state === 'stopped') {
      return
    }

    this.state = 'stopped'
    await this.plugins.stopWatching()
    this.shutdown.abort(new DOMException('App stopped', 'AbortError'))
    await this.whenIdle()
    await this.plugins.stop()
    this.tasks.stop()
    await this.connections.stop()
    for (const adapter of this.adapters) {
      try {
        await adapter.stop()
      } catch (error) {
        this.logger.error({ err: error, platform: adapter.platform }, 'Failed to stop adapter')
      }
    }
    if (this.serverStarting) {
      try {
        await this.serverStarting
      } catch (error) {
        this.logger.debug({ err: error }, 'HTTP server startup failed before shutdown')
      }
    }
    await this.server?.stop()
    for (const bot of this.bots.list()) {
      this.unregisterBot(bot)
    }
    this.storage.close()
    this.logger.info('AsaBot stopped')
  }
}
