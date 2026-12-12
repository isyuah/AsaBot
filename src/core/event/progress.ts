import type { AdapterHost } from '../adapter.ts'
import type { SendResult } from '../bot.ts'
import { DeliveryAttempt, DeliveryError } from '../delivery.ts'
import { dispatchContext } from '../dispatch/trace.ts'
import { UnsupportedError } from '../errors.ts'
import { isSegment, normalizeSendable, type Sendable, seg } from '../message/index.ts'
import type { Session } from './types.ts'

export type ProgressMode = 'stream' | 'edit' | 'typing' | 'final'

export class ProgressClosedError extends Error {
  constructor(state: 'finishing' | 'finished' | 'cancelled') {
    super(`progress is ${state}`)
    this.name = 'ProgressClosedError'
  }
}

export interface ProgressOptions {
  signal?: AbortSignal
  mode?: 'auto' | 'final'
  format?: 'text' | 'markdown'
  minInterval?: number
  maxBytes?: number
  sendInitial?: boolean
}

export interface ProgressHandle {
  readonly mode: ProgressMode
  update(text: string): Promise<void>
  append(delta: string): Promise<void>
  finish(text?: string): Promise<SendResult>
  cancel(): Promise<void>
}

export type ProgressTransport = { cancel(): Promise<void> } & (
  | { mode: 'typing' }
  | {
      mode: 'stream' | 'edit'
      minInterval?: number
      maxFrameBytes?: number
      update(text: string): Promise<SendResult | undefined>
      finish(text: string): Promise<SendResult>
      sendPart?(content: Sendable): Promise<SendResult>
    }
)
export interface ProgressProvider {
  host: Pick<AdapterHost, 'prepareOutgoing' | 'canProgressOutgoing' | 'logger'>
  signal?: AbortSignal
  open(session: Session, options: ProgressOptions): Promise<ProgressTransport | undefined>
}

function textOf(content: Sendable): string {
  return normalizeSendable(content)
    .map((part) => {
      if (isSegment(part, 'text')) return part.data.text
      if (isSegment(part, 'markdown')) return part.data.content
      throw new TypeError(`渐进式回复不支持 ${part.type} 消息段`)
    })
    .join('')
}

function* frames(text: string, limit = Infinity) {
  if (Buffer.byteLength(text) <= limit) {
    yield text
    return
  }
  let part = ''
  let bytes = 0
  for (const point of text) {
    const size = Buffer.byteLength(point)
    if (bytes + size > limit) {
      yield part
      part = ''
      bytes = 0
    }
    part += point
    bytes += size
  }
  if (part) yield part
}

function combined(provider?: ProgressProvider, signal?: AbortSignal) {
  return provider?.signal ? AbortSignal.any(signal ? [signal, provider.signal] : [provider.signal]) : signal
}

function unsupportedBeforeDelivery(error: unknown): boolean {
  if (error instanceof UnsupportedError) return true
  return (
    error instanceof DeliveryError && error.code === 'DELIVERY_UNSUPPORTED' && error.outcome === 'not_sent'
  )
}

function waitWithSignal<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort)
        reject(error)
      },
    )
  })
}

export async function createProgress(
  session: Session,
  provider: ProgressProvider | undefined,
  initial?: string,
  options: ProgressOptions = {},
): Promise<ProgressHandle> {
  const controller = new AbortController()
  const callerSignal = options.signal
  const signal = combined(
    provider,
    callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal,
  )
  signal?.throwIfAborted()
  const limit = options.maxBytes ?? 1024 * 1024
  const interval = options.minInterval ?? 500
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !Number.isSafeInteger(interval) ||
    interval < 0 ||
    interval > 2147483647
  )
    throw new RangeError('progress 的 maxBytes 或 minInterval 超出范围')
  if (options.mode !== undefined && options.mode !== 'auto' && options.mode !== 'final')
    throw new TypeError('progress mode 必须是 auto 或 final')
  if (options.format !== undefined && options.format !== 'text' && options.format !== 'markdown')
    throw new TypeError('progress format 必须是 text 或 markdown')
  const checkSize = (bytes: number) => {
    if (bytes > limit) throw new RangeError('progress 内容超过 maxBytes 限制')
  }
  if (initial) checkSize(Buffer.byteLength(initial))
  const { bot, target } = session
  const encode = options.format === 'markdown' ? seg.markdown : seg.text
  const host = provider?.host
  const attempt = new DeliveryAttempt(bot, target)
  let transport =
    provider && options.mode !== 'final' && host?.canProgressOutgoing?.({ bot, target, message: [] })
      ? await provider.open(session, { ...options, signal })
      : undefined
  if (signal?.aborted) {
    try {
      await transport?.cancel()
    } catch (error) {
      throw new AggregateError([signal.reason, error], 'Progress setup and cleanup failed')
    }
    signal.throwIfAborted()
  }
  let native = transport && transport.mode !== 'typing' ? transport : undefined
  let mode: ProgressMode = transport?.mode ?? 'final'
  if (
    native &&
    ((native.minInterval !== undefined &&
      (!Number.isSafeInteger(native.minInterval) ||
        native.minInterval < 0 ||
        native.minInterval > 2147483647)) ||
      (native.maxFrameBytes !== undefined &&
        (!Number.isSafeInteger(native.maxFrameBytes) || native.maxFrameBytes < 1)))
  ) {
    try {
      await transport?.cancel()
    } catch (error) {
      throw new AggregateError(
        [new RangeError('平台渐进式回复限制无效'), error],
        'Progress setup and cleanup failed',
      )
    }
    throw new RangeError('平台渐进式回复限制无效')
  }
  const start = performance.now()
  const trace = dispatchContext.getStore()?.trace
  const stats = { mode, frames: 0, merged: 0, firstFrameMs: undefined as number | undefined, outcome: 'open' }
  if (trace) {
    trace.progress ??= []
    trace.progress.push(stats)
  }
  let content = ''
  let bytes = 0
  let nextAt = 0
  let active: Promise<void> | undefined
  let pending: PromiseWithResolvers<void> | undefined
  let timer: NodeJS.Timeout | undefined
  let finishing: Promise<SendResult> | undefined
  let cleanup: Promise<void> | undefined
  let failure: unknown
  let confirmed = false
  const clear = () => {
    clearTimeout(timer)
    timer = undefined
    signal?.removeEventListener('abort', abort)
  }
  const closeTransport = () => {
    if (!cleanup) {
      cleanup = (async () => {
        await active
        await transport?.cancel()
      })()
    }
    return cleanup
  }
  const stop = (error: unknown, outcome: string) => {
    clear()
    failure = error
    stats.outcome = outcome
    pending?.reject(error)
    pending = undefined
    controller.abort(error)
    void closeTransport().catch((err: unknown) =>
      host?.logger.warn({ err, eventId: session.id }, 'Progress cleanup failed'),
    )
  }
  const abort = () => {
    if (stats.outcome === 'open' || stats.outcome === 'finishing')
      stop(signal?.reason ?? new DOMException('Progress cancelled', 'AbortError'), 'cancelled')
  }
  const check = () => {
    signal?.throwIfAborted()
    if (failure) throw failure
    if (stats.outcome !== 'open') {
      if (stats.outcome === 'finishing' || stats.outcome === 'finished' || stats.outcome === 'cancelled')
        throw new ProgressClosedError(stats.outcome)
      throw new Error(`progress is ${stats.outcome}`)
    }
  }
  const sendPart = (value: Sendable) => {
    signal?.throwIfAborted()
    return native?.sendPart?.(value) ?? session.send(value)
  }
  const finishProgress = async (value: Sendable) => {
    if (!native) throw new Error('缺少原生回复通道')
    let last: SendResult | undefined
    for (const part of frames(textOf(value), native.maxFrameBytes)) {
      signal?.throwIfAborted()
      last = attempt.confirm(await (last ? sendPart(encode(part)) : native.finish(part)))
      signal?.throwIfAborted()
    }
    if (!last) throw new Error('没有可发送的内容')
    return last
  }
  const snapshot = async (text: string) => {
    if (!native || !host) return
    const parts = await waitWithSignal(
      host.prepareOutgoing({ bot, target, message: [encode(text)], stage: 'update', signal }),
      signal,
    )
    if (!Array.isArray(parts)) throw new Error('更新钩子不能接管发送')
    if (failure) throw failure
    const preview = frames(textOf(parts), native.maxFrameBytes).next().value
    if (!preview) throw new Error('没有可发送的内容')
    const receipt = await native.update(preview)
    if (receipt && !confirmed) {
      attempt.confirm(receipt)
      confirmed = true
    }
    stats.firstFrameMs ??= performance.now() - start
    stats.frames++
    nextAt = performance.now() + Math.max(interval, native.minInterval ?? 0)
    signal?.throwIfAborted()
  }
  const pump = () => {
    if (active || !pending || timer || stats.outcome !== 'open') return
    const delay = nextAt - performance.now()
    if (delay > 0) {
      timer = setTimeout(() => {
        timer = undefined
        pump()
      }, Math.ceil(delay))
      return
    }
    const frame = pending
    pending = undefined
    active = attempt
      .run(() => snapshot(content))
      .then(
        () => {
          if (failure) frame.reject(failure)
          else frame.resolve()
        },
        async (error: unknown) => {
          if (
            !failure &&
            stats.outcome === 'open' &&
            !confirmed &&
            stats.frames === 0 &&
            unsupportedBeforeDelivery(error)
          ) {
            try {
              await transport?.cancel()
              transport = undefined
              native = undefined
              mode = 'final'
              stats.mode = mode
              frame.resolve()
              return
            } catch (cleanupError) {
              const failure = new AggregateError([error, cleanupError], 'Progress fallback cleanup failed')
              frame.reject(failure)
              stop(failure, 'failed')
              return
            }
          }
          frame.reject(failure ?? error)
          if (!failure) stop(error, 'failed')
        },
      )
      .finally(() => {
        active = undefined
        pump()
      })
  }
  const write = async (text: string, append: boolean) => {
    check()
    if (!text) return
    const size = Buffer.byteLength(text) + (append ? bytes : 0)
    checkSize(size)
    content = append ? content + text : text
    bytes = size
    if (!native) return
    if (pending) stats.merged++
    let frame = pending
    if (!frame) {
      frame = Promise.withResolvers<void>()
      pending = frame
    }
    pump()
    await frame.promise
  }
  const complete = async (text: string) => {
    await active
    if (failure) throw failure
    signal?.throwIfAborted()
    if (!native || !host) {
      await closeTransport()
      signal?.throwIfAborted()
      return session.reply(encode(text))
    }
    try {
      const parts = await host.prepareOutgoing({
        bot,
        target,
        message: [encode(text)],
        stage: 'finish',
        finishProgress,
        sendPart,
        signal,
      })
      signal?.throwIfAborted()
      return Array.isArray(parts) ? finishProgress(parts) : parts.sent
    } catch (error) {
      if (stats.frames === 0 && !confirmed && unsupportedBeforeDelivery(error)) {
        await closeTransport()
        transport = undefined
        native = undefined
        mode = 'final'
        stats.mode = mode
        signal?.throwIfAborted()
        return session.reply(encode(text))
      }
      throw error
    }
  }
  const handle: ProgressHandle = {
    get mode() {
      return mode
    },
    update: (value) => write(value, false),
    append: (value) => write(value, true),
    finish(text = content) {
      if (finishing) return finishing
      try {
        check()
        if (!text) throw new RangeError('progress.finish 需要非空正文，或先调用 cancel')
        checkSize(Buffer.byteLength(text))
      } catch (error) {
        return Promise.reject(error)
      }
      stats.outcome = 'finishing'
      clear()
      const pendingUpdate = pending
      pending = undefined
      finishing = attempt
        .run(() => complete(text))
        .then(
          (result) => {
            stats.outcome = 'finished'
            pendingUpdate?.resolve()
            return result
          },
          (error: unknown) => {
            const reason = signal?.aborted ? signal.reason : error
            stop(reason, signal?.aborted ? 'cancelled' : 'failed')
            pendingUpdate?.reject(reason)
            throw reason
          },
        )
      return finishing
    },
    async cancel() {
      if (finishing) {
        try {
          await finishing
        } finally {
          await cleanup
        }
        return
      }
      abort()
      await cleanup
    },
  }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    check()
    if (initial && native) {
      await handle.update(initial)
      content = ''
      bytes = 0
    } else if (initial && options.sendInitial) await waitWithSignal(session.reply(encode(initial)), signal)
    check()
    return handle
  } catch (error) {
    if (!failure) stop(error, 'failed')
    if (unsupportedBeforeDelivery(error) && native) {
      await cleanup
      return createProgress(session, provider, initial, { ...options, mode: 'final' })
    }
    throw error
  }
}

export async function streamProgress(
  session: Session,
  deltas: AsyncIterable<string>,
  options: ProgressOptions = {},
): Promise<SendResult> {
  const signal = options.signal
  const progress = await session.progress(undefined, options)
  let iterator: AsyncIterator<string> | undefined
  let rejectNext: ((reason: unknown) => void) | undefined
  const abort = () => rejectNext?.(signal?.reason)
  signal?.addEventListener('abort', abort, { once: true })
  try {
    iterator = deltas[Symbol.asyncIterator]()
    let batch = ''
    let count = 0
    let sentFirst = false
    while (true) {
      signal?.throwIfAborted()
      const next = iterator.next()
      const item = signal
        ? await new Promise<IteratorResult<string>>((resolve, reject) => {
            rejectNext = reject
            next.then(resolve, reject)
            if (signal.aborted) abort()
          })
        : await next
      if (item.done) break
      batch += item.value
      if (
        ++count >= 32 ||
        batch.length >= 2048 ||
        (count === 1 && progress.mode !== 'final' && progress.mode !== 'typing' && !sentFirst)
      ) {
        await progress.append(batch)
        sentFirst = true
        count = 0
        batch = ''
      }
    }
    if (batch) await progress.append(batch)
    return await progress.finish()
  } catch (error) {
    const cleanupErrors: unknown[] = []
    try {
      if (signal?.aborted) void iterator?.return?.()
      else await iterator?.return?.()
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError)
    }
    try {
      await progress.cancel()
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError)
    }
    if (cleanupErrors.length)
      throw new AggregateError([error, ...cleanupErrors], 'Progress stream and cleanup failed')
    throw error
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}
