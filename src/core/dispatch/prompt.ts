import type { PromptOptions, Session } from '../event/index.ts'
import type { Sendable } from '../message/index.ts'
import { parseDuration } from '../utils/duration.ts'
import type { Activity } from './activity.ts'
import { scheduleTimeout } from './timer.ts'
import { type DispatchContext, dispatchContext } from './trace.ts'

interface Waiter {
  owner: string
  context?: DispatchContext
  activity?: Activity
  filter?: (session: Session) => boolean
  finish(session: Session | null, reason?: 'expired' | 'replaced'): void
  fail(error: unknown): void
}

export class PromptManager {
  private readonly waiters = new Map<string, Waiter>()
  private readonly defaultTimeout: number
  private readonly maxTimeout: number
  private readonly bind: (session: Session, signal: AbortSignal) => Session
  private readonly replaceInteraction: (session: Session, scope: 'user' | 'channel') => void

  constructor(
    defaultTimeout: number,
    maxTimeout: number,
    bind: (session: Session, signal: AbortSignal) => Session,
    replaceInteraction: (session: Session, scope: 'user' | 'channel') => void = () => undefined,
  ) {
    this.defaultTimeout = defaultTimeout
    this.maxTimeout = maxTimeout
    this.bind = bind
    this.replaceInteraction = replaceInteraction
  }

  prompt(
    session: Session,
    text: Sendable | undefined,
    signal: AbortSignal,
    options: PromptOptions = {},
    onWaiting?: () => void,
    onResume?: () => void,
    owner = dispatchContext.getStore()?.plugin ?? 'core',
    activity?: Activity,
  ): Promise<Session | null> {
    if (signal.aborted) return Promise.reject(signal.reason)
    const timeout = Math.min(
      options.timeout === undefined ? this.defaultTimeout : parseDuration(options.timeout),
      this.maxTimeout,
    )
    const user = options.scope === 'channel' ? undefined : session.userId
    const key = JSON.stringify([session.channelKey, options.scope ?? 'user', user])
    this.replaceInteraction(session, options.scope ?? 'user')
    this.waiters.get(key)?.finish(null, 'replaced')

    return new Promise<Session | null>((resolve, reject) => {
      let settled = false
      let cancelTimer: () => void
      const cleanup = (): boolean => {
        if (settled) return false
        settled = true
        onResume?.()
        cancelTimer()
        signal.removeEventListener('abort', onAbort)
        if (this.waiters.get(key) === waiter) this.waiters.delete(key)
        return true
      }
      const onAbort = (): void => {
        if (cleanup()) reject(signal.reason)
      }
      const waiter: Waiter = {
        owner,
        context: dispatchContext.getStore(),
        activity,
        ...(options.filter === undefined ? {} : { filter: options.filter }),
        finish: (answer, reason) => {
          if (cleanup()) {
            try {
              if (answer === null && reason) options.onEnd?.(reason)
            } catch (error) {
              reject(error)
              return
            }
            resolve(answer === null ? null : this.bind(answer, signal))
          }
        },
        fail: (error) => {
          if (cleanup()) reject(error)
        },
      }
      cancelTimer = scheduleTimeout(timeout, () => waiter.finish(null, 'expired'))
      this.waiters.set(key, waiter)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) {
        onAbort()
        return
      }
      if (text !== undefined) {
        void session.send(text).then(
          () => {
            if (!settled) onWaiting?.()
          },
          (error: unknown) => waiter.fail(error),
        )
      } else onWaiting?.()
    })
  }

  cancelForInteraction(session: Session, scope: 'user' | 'channel'): void {
    const keys =
      scope === 'user'
        ? [JSON.stringify([session.channelKey, 'user', session.userId])]
        : [
            JSON.stringify([session.channelKey, 'user', session.userId]),
            JSON.stringify([session.channelKey, 'channel', undefined]),
          ]
    for (const key of keys) this.waiters.get(key)?.finish(null, 'replaced')
  }

  consume(session: Session): { owner: string; settled: Promise<void> } | undefined {
    // A user-scoped prompt is more specific than a channel-scoped one, so it gets the message first.
    const candidates = [
      this.waiters.get(JSON.stringify([session.channelKey, 'user', session.userId])),
      this.waiters.get(JSON.stringify([session.channelKey, 'channel', undefined])),
    ]
    for (const waiter of candidates) {
      if (!waiter) continue
      try {
        if (waiter.filter !== undefined && !waiter.filter(session)) continue
      } catch (error) {
        waiter.fail(error)
        continue
      }
      const current = dispatchContext.getStore()
      if (current) {
        // Resumed handlers and their enclosing middleware belong to the answer's dispatch.
        for (let context = waiter.context; context; context = context.parent) {
          context.eventId = current.eventId
          context.trace = current.trace
          context.active = current.active
          context.target = current.target
          context.actor = current.actor
        }
      }
      waiter.finish(session)
      return { owner: waiter.owner, settled: waiter.activity?.whenBranchInactive() ?? Promise.resolve() }
    }
    return undefined
  }
}
