import { randomUUID } from 'node:crypto'
import type { Logger } from 'pino'
import type { Config } from '../config/schema.ts'
import type { ActivityTracker } from '../dispatch/activity.ts'
import { scheduleTimeout } from '../dispatch/timer.ts'
import { dispatchContext } from '../dispatch/trace.ts'
import type { Session } from '../event/types.ts'
import { pluginExecution } from '../plugin/execution.ts'
import type { Target } from '../target.ts'
import { abortable } from '../utils/abort.ts'
import { parseDuration } from '../utils/duration.ts'
import { LruSet } from '../utils/lru.ts'
import { pollPrompt } from './text.ts'
import type {
  InteractionCard,
  InteractionDispatchResult,
  InteractionInput,
  InteractionProvider,
  InteractionRuntime,
  InteractionStart,
  InteractionView,
  InteractionWaitHooks,
  UiOptions,
  UiPollHandle,
  UiPollOptions,
  UiPollSnapshot,
  UiPollVote,
  UiTerminalStatus,
} from './types.ts'
import { isCancelInput, parseBooleanInput, resolveMultiple, resolveOption } from './validation.ts'

interface ActiveInteraction {
  id: string
  owner: string
  session: Session
  provider: InteractionProvider
  signal: AbortSignal
  target: Target
  allowedUsers: ReadonlySet<string>
  view: InteractionView
  version: number
  messageId?: string
  inputQueue: (InteractionInput | UiTerminalStatus)[]
  nextWaiters: ((input: InteractionInput | UiTerminalStatus) => void)[]
  pendingInputs: InteractionInput[]
  waiting: boolean
  claimed: boolean
  respondent?: string
  context?: ReturnType<typeof dispatchContext.getStore>
  endsAt: number
  controller: AbortController
  wait?: InteractionWaitHooks
  updateFromInput?: InteractionInput['updateView']
  seenEvents: LruSet<string>
  closed?: UiTerminalStatus
  closeAfterPresent?: boolean
  removeAbort: () => void
  cancelTimer: () => void
}

interface ActivePoll<Value = unknown> {
  id: string
  code: string
  owner: string
  session: Session
  provider?: InteractionProvider
  signal: AbortSignal
  target: Target
  options: UiPollOptions<Value>
  messageId?: string
  version: number
  votes: Map<string, UiPollVote<Value>>
  seenEvents: LruSet<string>
  pendingInputs: InteractionInput[]
  updates: Promise<void>
  operations: Promise<void>
  endsAt: number
  closed: boolean
  closing?: Promise<UiPollSnapshot<Value>>
  removeAbort: () => void
  cancelTimer: () => void
  resolve(snapshot: UiPollSnapshot<Value>): void
}

function actionIds(view: InteractionView): InteractionCard['actions'] {
  switch (view.kind) {
    case 'confirm':
      return [
        { id: 'yes', label: '是' },
        { id: 'no', label: '否' },
        { id: 'cancel', label: '取消' },
      ]
    case 'select':
      return [
        ...view.options.map((option) => ({ id: `select:${option.id}`, label: option.label })),
        { id: 'cancel', label: '取消' },
      ]
    case 'multiSelect':
      return [
        { id: 'submit', label: '提交选择' },
        { id: 'cancel', label: '取消' },
      ]
    case 'form':
      return [
        { id: 'submit', label: '提交' },
        { id: 'cancel', label: '取消' },
      ]
    case 'paginate':
      return [
        ...(view.hasPrevious ? [{ id: 'previous', label: '上一页' }] : []),
        ...(view.hasNext ? [{ id: 'next', label: '下一页' }] : []),
        ...view.options.map((option) => ({ id: `select:${option.id}`, label: option.label })),
        { id: 'cancel', label: '取消' },
      ]
    case 'menu':
      return [
        ...(view.path.length ? [{ id: 'back', label: '返回' }] : []),
        ...view.items.map((item) => ({ id: `select:${item.id}`, label: item.label })),
        { id: 'cancel', label: '取消' },
      ]
    case 'poll':
      return [
        { id: 'vote', label: '投票' },
        { id: 'close', label: '结束投票' },
      ]
  }
}

function sameTarget(left: Target, right: Target): boolean {
  return (
    left.platform === right.platform &&
    left.selfId === right.selfId &&
    left.type === right.type &&
    left.id === right.id &&
    left.thread?.id === right.thread?.id &&
    left.thread?.rootMessageId === right.thread?.rootMessageId
  )
}

function textScope(target: Target, userId: string): string {
  return JSON.stringify([
    target.platform,
    target.selfId,
    target.type,
    target.id,
    target.thread?.id,
    target.thread?.rootMessageId,
    userId,
  ])
}

function pollCode(interactionId: string): string {
  return interactionId.slice('asabot-'.length).replaceAll('-', '').slice(0, 8).toLowerCase()
}

export class InteractionManager implements InteractionRuntime {
  readonly defaultTimeout: number
  readonly maxTimeout: number
  private readonly logger: Logger
  private readonly activity: ActivityTracker
  private readonly active = new Map<string, ActiveInteraction>()
  private readonly scope = new Map<string, string>()
  private readonly textScopes = new Map<string, Set<string>>()
  private readonly polls = new Map<string, ActivePoll>()
  private readonly pollCodes = new Map<string, string>()
  private readonly closed = new LruSet<string>(5000)
  private pluginSignal: (owner: string) => AbortSignal | undefined = () => undefined
  private enabled: (owner: string, target: Target) => boolean = () => true
  private replacePrompt: (session: Session, scope: 'user' | 'channel') => void = () => undefined

  constructor(config: Config, logger: Logger, shutdown: AbortSignal, activity: ActivityTracker) {
    this.defaultTimeout = config.dispatch.promptTimeout
    this.maxTimeout = config.dispatch.maxPromptTimeout
    this.logger = logger
    this.activity = activity
    shutdown.addEventListener('abort', () => {
      for (const interaction of this.active.values()) this.finish(interaction, 'cancelled')
      for (const poll of this.polls.values()) void this.trackPollWork(this.finishPoll(poll))
    })
  }

  setPluginSignalResolver(resolve: (owner: string) => AbortSignal | undefined): void {
    this.pluginSignal = resolve
  }

  setEnabledFilter(enabled: (owner: string, target: Target) => boolean): void {
    this.enabled = enabled
  }

  setPromptReplacer(replace: (session: Session, scope: 'user' | 'channel') => void): void {
    this.replacePrompt = replace
  }

  replaceWithPrompt(session: Session, _scope: 'user' | 'channel'): void {
    const id = this.scope.get(textScope(session.target, session.userId))
    const entry = id && this.active.get(id)
    if (entry) this.finish(entry, 'replaced')
  }

  async start(
    session: Session,
    owner: string,
    signal: AbortSignal,
    provider: InteractionProvider | undefined,
    view: InteractionView,
    options: UiOptions,
    wait?: InteractionWaitHooks,
  ): Promise<InteractionStart | undefined> {
    if (!provider?.canPresent(view)) return undefined
    signal.throwIfAborted()
    this.replacePrompt(session, 'user')
    const id = `asabot-${randomUUID()}`
    const controller = new AbortController()
    const lifetime = AbortSignal.any([signal, controller.signal])
    const scope = textScope(session.target, session.userId)
    const replacedId = this.scope.get(scope)
    const replaced = replacedId === undefined ? undefined : this.active.get(replacedId)
    if (replaced) this.finish(replaced, 'replaced')

    const timeout = Math.min(
      options.timeout === undefined ? this.defaultTimeout : parseDuration(options.timeout),
      this.maxTimeout,
    )
    const entry: ActiveInteraction = {
      id,
      owner,
      session,
      provider,
      signal: lifetime,
      target: session.target,
      allowedUsers: new Set(options.allowedUsers ?? [session.userId]),
      view,
      version: 0,
      inputQueue: [],
      nextWaiters: [],
      pendingInputs: [],
      waiting: false,
      claimed: false,
      context: dispatchContext.getStore(),
      endsAt: Date.now() + timeout,
      controller,
      ...(wait === undefined ? {} : { wait }),
      seenEvents: new LruSet<string>(512),
      removeAbort: () => {},
      cancelTimer: () => {},
    }
    entry.removeAbort = () => lifetime.removeEventListener('abort', onAbort)
    const onAbort = () => this.finish(entry, 'cancelled')
    entry.cancelTimer = scheduleTimeout(timeout, () => this.finish(entry, 'expired'))
    lifetime.addEventListener('abort', onAbort, { once: true })
    if (lifetime.aborted) {
      this.finish(entry, 'cancelled')
      return undefined
    }
    this.active.set(id, entry)
    this.scope.set(scope, id)
    for (const userId of entry.allowedUsers) {
      const key = textScope(entry.target, userId)
      let ids = this.textScopes.get(key)
      if (!ids) {
        ids = new Set()
        this.textScopes.set(key, ids)
      }
      ids.add(id)
    }

    const card = this.card(entry)
    try {
      const presentation = provider.present(session, card).then(async (sent) => {
        entry.messageId = sent.messageId
        if (entry.closeAfterPresent) await provider.close?.(session, sent.messageId)
      })
      await abortable(presentation, lifetime)
      for (const input of entry.pendingInputs.splice(0)) this.queueInput(entry, input)
    } catch (error) {
      if (!entry.closed) {
        this.finish(entry, 'cancelled')
        throw error
      }
    }

    const next = async (): Promise<InteractionInput | UiTerminalStatus> => {
      if (entry.closed) return entry.closed
      while (entry.inputQueue.length > 0) {
        const queued = entry.inputQueue.shift()
        if (
          queued &&
          typeof queued !== 'string' &&
          queued.version === entry.version &&
          (queued.messageId === undefined || queued.messageId === entry.messageId)
        )
          return queued
      }
      this.waitForInput(entry)
      return new Promise((resolve) => {
        entry.nextWaiters.push(resolve)
      })
    }
    const update = async (nextView: InteractionView): Promise<void> => {
      if (entry.closed) throw new Error(`交互已${entry.closed}`)
      entry.version++
      entry.view = nextView
      entry.claimed = false
      const updateFromInput = entry.updateFromInput
      entry.updateFromInput = undefined
      if (updateFromInput) await abortable(updateFromInput(this.card(entry)), lifetime)
      else {
        const messageId = entry.messageId
        if (!messageId) throw new Error('交互卡片尚未发送')
        const sent = await abortable(provider.update(session, messageId, this.card(entry)), lifetime)
        entry.messageId = sent.messageId
      }
    }
    return {
      interactionId: id,
      signal: entry.signal,
      status: () => entry.closed,
      next,
      update,
      close: (status = 'cancelled') => this.finish(entry, status),
    }
  }

  handle(input: InteractionInput): InteractionDispatchResult {
    const interaction = this.active.get(input.interactionId)
    if (interaction) {
      if (Date.now() >= interaction.endsAt) {
        this.finish(interaction, 'expired')
        return 'stale'
      }
      if (interaction.seenEvents.has(input.eventId)) return 'handled'
      interaction.seenEvents.add(input.eventId)
      if (!sameTarget(interaction.target, input.target)) return 'handled'
      if (
        input.actor.platform !== interaction.target.platform ||
        input.actor.selfId !== interaction.target.selfId
      )
        return 'handled'
      if (!interaction.allowedUsers.has(input.actor.userId)) return 'handled'
      if (input.version !== interaction.version) return 'handled'
      if (!this.enabled(interaction.owner, input.target)) return 'handled'
      if (
        !actionIds(interaction.view).some(
          ({ id }) => id === input.action || id.startsWith(`${input.action}:`),
        )
      )
        return 'handled'
      if (interaction.messageId === undefined) interaction.pendingInputs.push(input)
      else if (input.messageId === undefined || input.messageId === interaction.messageId) {
        this.queueInput(interaction, input)
      }
      return 'handled'
    }

    const poll = this.polls.get(input.interactionId)
    if (poll) {
      if (poll.seenEvents.has(input.eventId)) return 'handled'
      poll.seenEvents.add(input.eventId)
      if (!sameTarget(poll.target, input.target) || !this.enabled(poll.owner, input.target)) return 'handled'
      if (input.actor.platform !== poll.target.platform || input.actor.selfId !== poll.target.selfId)
        return 'handled'
      if (poll.closing || poll.closed || Date.now() >= poll.endsAt) return 'stale'
      if (
        input.version < 0 ||
        input.version > poll.version ||
        (input.messageId !== undefined && poll.messageId && poll.messageId !== input.messageId)
      )
        return 'handled'
      if (poll.messageId === undefined) {
        poll.pendingInputs.push(input)
        return 'handled'
      }
      if (input.action === 'close' && input.actor.userId !== poll.session.userId) return 'handled'
      if (input.action === 'close')
        void this.trackPollWork(
          pluginExecution.run(poll.owner, () => this.finishPoll(poll, input.updateView)),
        )
      else
        poll.operations = this.trackPollWork(
          poll.operations.then(() =>
            pluginExecution.run(poll.owner, () => this.handlePollInput(poll, input)),
          ),
        ).catch((error: unknown) =>
          this.logger.warn(
            { err: error, eventId: input.eventId, interactionId: input.interactionId },
            'Interaction input failed',
          ),
        )
      return 'handled'
    }
    return input.interactionId.startsWith('asabot-') || this.closed.has(input.interactionId) ? 'stale' : false
  }

  consumeText(session: Session): { owner: string; settled: Promise<void> } | undefined {
    const match = /^(?:投票|vote)\s+([\da-f]{8})\s+([\d\s,，、]+)$/i.exec(session.text.trim())
    if (!match) return this.consumeInteractionText(session)
    const id = this.pollCodes.get(match[1]?.toLowerCase() ?? '')
    const poll = id === undefined ? undefined : this.polls.get(id)
    if (
      !poll ||
      !sameTarget(poll.target, session.target) ||
      poll.closed ||
      poll.closing ||
      Date.now() >= poll.endsAt
    )
      return undefined
    if (!this.enabled(poll.owner, session.target)) {
      void this.finishPoll(poll)
      return undefined
    }
    const values = (match[2] ?? '')
      .trim()
      .split(/[\s,，、]+/)
      .filter(Boolean)
    const indexes = values.map((value) => Number(value) - 1)
    if (
      indexes.length === 0 ||
      indexes.some(
        (index) => !Number.isInteger(index) || index < 0 || index >= poll.options.options.length,
      ) ||
      new Set(indexes).size !== indexes.length ||
      (!poll.options.multiple && indexes.length !== 1)
    ) {
      const settled = this.sendPollMessage(
        poll,
        session,
        `投票码有效，请重新回复 1-${poll.options.options.length} 的编号。`,
      )
      return { owner: poll.owner, settled }
    }
    if (poll.seenEvents.has(session.id)) return { owner: poll.owner, settled: Promise.resolve() }
    poll.seenEvents.add(session.id)
    const settled = poll.operations.then(() => this.castVote(poll, session, indexes))
    poll.operations = settled.catch((err: unknown) =>
      this.logger.warn({ err, interactionId: poll.id }, 'Text vote failed'),
    )
    return { owner: poll.owner, settled }
  }

  async poll<Value>(
    session: Session,
    owner: string,
    signal: AbortSignal,
    provider: InteractionProvider | undefined,
    options: UiPollOptions<Value>,
  ): Promise<UiPollHandle<Value>> {
    const ownerSignal = this.pluginSignal(owner) ?? signal
    const lifetime = options.signal ? AbortSignal.any([ownerSignal, options.signal]) : ownerSignal
    lifetime.throwIfAborted()
    const duration = Math.min(
      options.timeout === undefined ? Math.min(this.maxTimeout, 30 * 60_000) : parseDuration(options.timeout),
      this.maxTimeout,
    )
    let id = `asabot-${randomUUID()}`
    let code = pollCode(id)
    while (this.pollCodes.has(code)) {
      id = `asabot-${randomUUID()}`
      code = pollCode(id)
    }
    let resolve!: (snapshot: UiPollSnapshot<Value>) => void
    const result = new Promise<UiPollSnapshot<Value>>((done) => {
      resolve = done
    })
    const poll: ActivePoll<Value> = {
      id,
      code,
      owner,
      session,
      ...(provider?.canPresent(this.pollView(id, options)) ? { provider } : {}),
      signal: lifetime,
      target: session.target,
      options,
      version: 0,
      votes: new Map(),
      seenEvents: new LruSet<string>(4096),
      pendingInputs: [],
      updates: Promise.resolve(),
      operations: Promise.resolve(),
      endsAt: Date.now() + duration,
      closed: false,
      removeAbort: () => lifetime.removeEventListener('abort', onAbort),
      cancelTimer: () => {},
      resolve,
    }
    const onAbort = () => void this.trackPollWork(this.finishPoll(poll))
    poll.cancelTimer = scheduleTimeout(duration, () => void this.trackPollWork(this.finishPoll(poll)))
    lifetime.addEventListener('abort', onAbort, { once: true })
    if (lifetime.aborted) {
      await this.finishPoll(poll)
      return this.pollHandle(poll, result)
    }
    this.polls.set(id, poll)
    this.pollCodes.set(code, id)
    try {
      const view = this.pollView(id, options, poll)
      if (poll.provider) {
        const sent = await poll.provider.present(session, this.cardFor(id, 0, view))
        poll.messageId = sent.messageId
        for (const input of poll.pendingInputs.splice(0)) {
          if (!input.messageId || input.messageId === poll.messageId) await this.handlePollInput(poll, input)
        }
        if (poll.closed) {
          poll.version++
          await poll.provider.update(
            session,
            sent.messageId,
            this.cardFor(poll.id, poll.version, this.pollView(poll.id, poll.options, poll)),
          )
        }
      } else {
        await pluginExecution.run(owner, () => session.send(pollPrompt(this.snapshotPoll(poll))))
      }
    } catch (error) {
      await this.finishPoll(poll)
      throw error
    }
    return this.pollHandle(poll, result)
  }

  private pollHandle<Value>(
    poll: ActivePoll<Value>,
    result: Promise<UiPollSnapshot<Value>>,
  ): UiPollHandle<Value> {
    return {
      interactionId: poll.id,
      result,
      snapshot: () => this.snapshotPoll(poll),
      close: () => this.finishPoll(poll),
    }
  }

  private card(entry: ActiveInteraction): InteractionCard {
    return { ...this.cardFor(entry.id, entry.version, entry.view), endsAt: entry.endsAt }
  }

  private cardFor(id: string, version: number, view: InteractionView): InteractionCard {
    return { id, version, view, actions: actionIds(view) }
  }

  private queueInput(entry: ActiveInteraction, input: InteractionInput): void {
    if (
      entry.claimed ||
      entry.closed ||
      input.version !== entry.version ||
      (input.messageId && input.messageId !== entry.messageId)
    )
      return
    if (entry.respondent && entry.respondent !== input.actor.userId) return
    if (Date.now() >= entry.endsAt) {
      this.finish(entry, 'expired')
      return
    }
    entry.claimed = true
    entry.respondent = input.actor.userId
    if (entry.context) entry.context.actor = input.actor
    entry.updateFromInput = input.updateView
    this.resumeInput(entry)
    const waiter = entry.nextWaiters.shift()
    if (waiter) waiter(input)
    else entry.inputQueue.push(input)
  }

  private waitForInput(entry: ActiveInteraction): void {
    if (entry.waiting || entry.closed) return
    entry.waiting = true
    entry.wait?.onWaiting()
  }

  private resumeInput(entry: ActiveInteraction): void {
    if (!entry.waiting) return
    entry.waiting = false
    entry.wait?.onResume()
  }

  private consumeInteractionText(session: Session): { owner: string; settled: Promise<void> } | undefined {
    const activeIds = this.textScopes.get(textScope(session.target, session.userId))
    if (!activeIds) return undefined
    for (const id of [...activeIds].reverse()) {
      const entry = this.active.get(id)
      if (!entry || !sameTarget(entry.target, session.target)) continue
      if (
        !this.enabled(entry.owner, entry.target) ||
        entry.claimed ||
        (entry.respondent && entry.respondent !== session.userId)
      )
        continue
      const text = session.text.trim()
      let action: string | undefined
      let data: unknown
      if (entry.view.kind === 'confirm') {
        if (isCancelInput(text)) action = 'cancel'
        else {
          const answer = parseBooleanInput(text)
          if (answer !== undefined) action = answer ? 'yes' : 'no'
        }
      } else if (entry.view.kind === 'select' || entry.view.kind === 'paginate') {
        if (isCancelInput(text)) action = 'cancel'
        else if (entry.view.kind === 'paginate' && /^(?:n|next)$/i.test(text) && entry.view.hasNext)
          action = 'next'
        else if (
          entry.view.kind === 'paginate' &&
          /^(?:p|prev|previous)$/i.test(text) &&
          entry.view.hasPrevious
        )
          action = 'previous'
        else {
          const option = resolveOption(text, entry.view.options)
          if (option) {
            action = 'select'
            data = option.id
          }
        }
      } else if (entry.view.kind === 'multiSelect') {
        if (isCancelInput(text)) action = 'cancel'
        else {
          const options = resolveMultiple(text, entry.view.options)
          if (options && options.length >= entry.view.min && options.length <= entry.view.max) {
            action = 'submit'
            data = options.map((option) => option.id)
          }
        }
      } else if (entry.view.kind === 'menu') {
        if (isCancelInput(text)) action = 'cancel'
        else if (entry.view.path.length > 0 && /^(?:p|back)$/i.test(text)) action = 'back'
        else {
          const value = text.trim()
          const options = entry.view.items
          const item = /^\d+$/.test(value)
            ? options[Number(value) - 1]
            : (options.find((option) => option.id === value) ??
              (options.filter((option) => option.label === value).length === 1
                ? options.find((option) => option.label === value)
                : undefined))
          if (item) {
            action = 'select'
            data = item.id
          }
        }
      }
      if (!action) continue
      const input: InteractionInput = {
        interactionId: entry.id,
        version: entry.version,
        action,
        ...(data === undefined ? {} : { data }),
        actor: { platform: session.platform, selfId: session.selfId, userId: session.userId },
        target: session.target,
        eventId: session.id,
      }
      if (entry.seenEvents.has(input.eventId)) return { owner: entry.owner, settled: Promise.resolve() }
      entry.seenEvents.add(input.eventId)
      if (entry.messageId === undefined) entry.pendingInputs.push(input)
      else this.queueInput(entry, input)
      return {
        owner: entry.owner,
        settled: entry.wait?.whenBranchInactive() ?? Promise.resolve(),
      }
    }
    return undefined
  }

  private finish(entry: ActiveInteraction, status: UiTerminalStatus): void {
    if (entry.closed) return
    entry.closed = status
    this.resumeInput(entry)
    entry.removeAbort()
    entry.cancelTimer()
    entry.controller.abort(new DOMException(`交互已${status}`, 'AbortError'))
    this.active.delete(entry.id)
    this.closed.add(entry.id)
    const key = textScope(entry.target, entry.session.userId)
    if (this.scope.get(key) === entry.id) this.scope.delete(key)
    for (const userId of entry.allowedUsers) {
      const scopeKey = textScope(entry.target, userId)
      const ids = this.textScopes.get(scopeKey)
      ids?.delete(entry.id)
      if (ids?.size === 0) this.textScopes.delete(scopeKey)
    }
    for (const waiter of entry.nextWaiters.splice(0)) waiter(status)
    if (entry.updateFromInput && entry.messageId) {
      const updateFromInput = entry.updateFromInput
      entry.updateFromInput = undefined
      void updateFromInput({ ...this.card(entry), closed: true }).catch((error: unknown) =>
        this.logger.debug({ err: error, interactionId: entry.id }, 'Failed to close interaction card'),
      )
    } else if (entry.provider.close) {
      if (entry.messageId) {
        void entry.provider
          .close(entry.session, entry.messageId)
          .catch((error: unknown) =>
            this.logger.warn({ err: error, interactionId: entry.id }, 'Failed to close interaction card'),
          )
      } else entry.closeAfterPresent = true
    }
  }

  private async handlePollInput<Value>(poll: ActivePoll<Value>, input: InteractionInput): Promise<void> {
    if (poll.closed) return
    if (input.action === 'close') {
      if (input.actor.userId === poll.session.userId) await this.finishPoll(poll, input.updateView)
      return
    }
    if (input.action !== 'vote') return
    const ids = Array.isArray(input.data) ? input.data.map(String) : []
    const indexes = ids.map((id) => poll.options.options.findIndex((option) => option.id === id))
    if (
      indexes.length === 0 ||
      indexes.some((index) => index < 0) ||
      new Set(indexes).size !== indexes.length ||
      (!poll.options.multiple && indexes.length !== 1)
    )
      return
    await this.castVote(poll, input.actor, indexes, input.updateView)
  }

  private async castVote<Value>(
    poll: ActivePoll<Value>,
    actor: Pick<Session, 'platform' | 'selfId' | 'userId'>,
    indexes: number[],
    updateFromInput?: InteractionInput['updateView'],
  ): Promise<void> {
    if (poll.closed || poll.signal.aborted || !this.enabled(poll.owner, poll.target)) return
    const allowed = poll.options.allowedUsers
    if (allowed && !allowed.includes(actor.userId)) return
    const existing = poll.votes.get(actor.userId)
    if (existing && !poll.options.allowChange) {
      await this.sendPollMessage(poll, poll.session, '你的投票已记录。')
      return
    }
    const choices = indexes.map((index) => {
      const option = poll.options.options[index]
      if (!option) throw new RangeError('无效的投票选项')
      return option
    })
    poll.votes.set(actor.userId, {
      actor: { platform: actor.platform, selfId: actor.selfId, userId: actor.userId },
      optionIds: choices.map((option) => option.id),
      values: choices.map((option) => option.value),
      submittedAt: Date.now(),
    })
    if (poll.provider && poll.messageId) {
      const view = this.pollView(poll.id, poll.options, poll)
      await this.queuePollUpdate(poll, view, updateFromInput)
    } else await this.sendPollMessage(poll, poll.session, pollPrompt(this.snapshotPoll(poll)))
  }

  private queuePollUpdate<Value>(
    poll: ActivePoll<Value>,
    view: InteractionView,
    updateFromInput?: InteractionInput['updateView'],
  ): Promise<void> {
    const update = async () => {
      const card = { ...this.cardFor(poll.id, poll.version, view), ...(poll.closed ? { closed: true } : {}) }
      if (updateFromInput) await pluginExecution.run(poll.owner, () => updateFromInput(card))
      else {
        const provider = poll.provider
        const messageId = poll.messageId
        if (provider && messageId) {
          const sent = await pluginExecution.run(poll.owner, () =>
            provider.update(poll.session, messageId, card),
          )
          poll.messageId = sent.messageId
        }
      }
    }
    poll.updates = poll.updates.then(update).catch((error: unknown) => {
      this.logger.warn({ err: error, interactionId: poll.id }, 'Failed to update poll card')
    })
    return poll.updates
  }

  private async sendPollMessage<Value>(
    poll: ActivePoll<Value>,
    session: Pick<Session, 'send'>,
    text: string,
  ): Promise<void> {
    await pluginExecution
      .run(poll.owner, () => session.send(text))
      .then(
        () => undefined,
        (error: unknown) =>
          this.logger.debug({ err: error, interactionId: poll.id }, 'Poll response could not be sent'),
      )
  }

  private pollView<Value>(
    id: string,
    options: UiPollOptions<Value>,
    poll?: ActivePoll<Value>,
  ): InteractionView {
    const provisional: UiPollSnapshot<Value> = poll
      ? this.snapshotPoll(poll)
      : {
          interactionId: id,
          code: pollCode(id),
          title: options.title,
          options: options.options,
          votes: [],
          counts: options.options.map((option) => ({ id: option.id, label: option.label, count: 0 })),
          closed: false,
          endsAt:
            Date.now() +
            (options.timeout === undefined
              ? Math.min(this.maxTimeout, 30 * 60_000)
              : parseDuration(options.timeout)),
        }
    return {
      kind: 'poll',
      title: options.title,
      ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
      options: options.options,
      multiple: options.multiple ?? false,
      snapshot: provisional,
    }
  }

  private snapshotPoll<Value>(poll: ActivePoll<Value>): UiPollSnapshot<Value> {
    return {
      interactionId: poll.id,
      code: poll.code,
      title: poll.options.title,
      options: poll.options.options,
      votes: [...poll.votes.values()],
      counts: poll.options.options.map((option) => ({
        id: option.id,
        label: option.label,
        count: [...poll.votes.values()].filter((vote) => vote.optionIds.includes(option.id)).length,
      })),
      closed: poll.closed,
      endsAt: poll.endsAt,
    }
  }

  private finishPoll<Value>(
    poll: ActivePoll<Value>,
    updateFromInput?: InteractionInput['updateView'],
  ): Promise<UiPollSnapshot<Value>> {
    if (poll.closed) return Promise.resolve(this.snapshotPoll(poll))
    if (poll.closing) return poll.closing
    const closing = this.completePoll(poll, updateFromInput)
    poll.closing = closing
    return closing
  }

  private trackPollWork<T>(work: Promise<T>): Promise<T> {
    const activity = this.activity.begin()
    return work.finally(() => activity.finish())
  }

  private async completePoll<Value>(
    poll: ActivePoll<Value>,
    updateFromInput?: InteractionInput['updateView'],
  ): Promise<UiPollSnapshot<Value>> {
    await poll.operations
    await poll.updates
    poll.closed = true
    poll.removeAbort()
    poll.cancelTimer()
    this.polls.delete(poll.id)
    this.pollCodes.delete(poll.code)
    this.closed.add(poll.id)
    const snapshot = this.snapshotPoll(poll)
    poll.resolve(snapshot)
    if (poll.provider && poll.messageId && this.enabled(poll.owner, poll.target)) {
      try {
        poll.version++
        const view = this.pollView(poll.id, poll.options, poll)
        await this.queuePollUpdate(poll, view, updateFromInput)
      } catch (error) {
        this.logger.debug({ err: error, interactionId: poll.id }, 'Failed to mark poll closed')
      }
    } else if (!poll.provider && this.enabled(poll.owner, poll.target)) {
      await this.sendPollMessage(poll, poll.session, `投票结束。\n${pollPrompt(snapshot)}`)
    }
    return snapshot
  }
}
