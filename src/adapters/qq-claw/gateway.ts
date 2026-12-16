import { WebSocket } from 'ws'
import { z } from 'zod'
import type { AdapterHost } from '../../core/adapter.ts'
import { QQApiError, type QQClient } from './client.ts'
import { intents, type QQClawConfig } from './config.ts'

export const packet = z.object({
  op: z.int(),
  s: z.int().nonnegative().nullish(),
  t: z.string().nullish(),
  id: z.string().nullish(),
  d: z.unknown().optional(),
})
export interface GatewayEvents {
  ready(user?: unknown): void
  receive(type: string, data: unknown, id?: string): void
}
const hello = z.object({ heartbeat_interval: z.int().positive().max(2147483647) })
const ready = z.object({ session_id: z.string().min(1), user: z.unknown() })
const resume = z.object({ session: z.string().min(1), seq: z.int().nonnegative(), user: z.unknown() })
const gateway = z.object({ url: z.url({ protocol: /^wss$/ }) })
export type OpenSocket = (url: string) => WebSocket

export class QQGateway {
  readonly #client: QQClient
  readonly #host: AdapterHost
  readonly #events: GatewayEvents
  readonly #intents: number
  readonly #key: string
  readonly #open: OpenSocket
  #resume?: z.output<typeof resume>

  constructor(
    config: QQClawConfig,
    client: QQClient,
    host: AdapterHost,
    events: GatewayEvents,
    open: OpenSocket = (url) =>
      new WebSocket(url, { handshakeTimeout: config.requestTimeout, maxPayload: 16 * 1024 * 1024 }),
  ) {
    this.#client = client
    this.#host = host
    this.#events = events
    this.#open = open
    this.#intents = config.intents.reduce((mask, key) => mask | intents[key], 0)
    this.#key = `qq.session.${config.appId}.${this.#intents}`
    this.#resume = resume.safeParse(host.connection?.store.get(this.#key)).data
  }

  #save(state: z.output<typeof resume> | undefined) {
    this.#resume = state
    this.#host.connection?.store.set(this.#key, state ?? null, { ttl: 5 * 60_000 })
  }

  async connect() {
    const client = this.#client
    const { url } = gateway.parse(await client.request('GET', '/gateway'))
    const token = `QQBot ${await client.token()}`
    const { signal } = client
    signal.throwIfAborted()
    const socket = this.#open(url)
    let heartbeat: NodeJS.Timeout | undefined
    let awaitingAck = false
    let established = false
    let reset = false
    let invalidSession = false
    const stop = () => socket.terminate()
    const send = (op: number, d: unknown) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ op, d }))
    }
    const beat = () => {
      send(1, this.#resume?.seq ?? null)
      awaitingAck = true
    }
    const timeout = setTimeout(stop, 30_000)
    signal.addEventListener('abort', stop, { once: true })
    const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)))
    socket.on('error', () => {
      if (!signal.aborted) this.#host.logger.warn('QQ WebSocket 网络连接失败')
    })
    socket.on('message', (raw) => {
      if (signal.aborted || socket.readyState !== WebSocket.OPEN) return
      try {
        const { op, t, s, d, id } = packet.parse(JSON.parse(raw.toString()))
        switch (op) {
          case 10: {
            if (heartbeat) return stop()
            const interval = hello.parse(d).heartbeat_interval
            if (this.#resume) send(6, { token, session_id: this.#resume.session, seq: this.#resume.seq })
            else send(2, { token, intents: this.#intents, shard: [0, 1] })
            heartbeat = setInterval(() => (awaitingAck ? stop() : beat()), interval)
            return
          }
          case 1:
            return beat()
          case 11:
            awaitingAck = false
            return
          case 7:
            return stop()
          case 9:
            invalidSession = true
            reset = d !== true
            return stop()
          case 0:
            break
          default:
            return
        }
        if (t === 'READY') {
          const data = ready.parse(d)
          this.#save({ session: data.session_id, seq: s ?? 0, user: data.user })
        }
        if (!this.#resume || !t) return
        // The gateway may replay missed messages before it emits RESUMED.
        if (!established) {
          clearTimeout(timeout)
          this.#events.ready(this.#resume.user)
          established = true
        }
        if (t !== 'READY' && t !== 'RESUMED') this.#events.receive(t, d, id ?? undefined)
        if (s != null && s !== this.#resume.seq) this.#save({ ...this.#resume, seq: s })
      } catch {
        this.#host.logger.warn('QQ 网关事件解析或分发失败')
        if (!established) stop()
      }
    })
    const code = await closed
    clearTimeout(timeout)
    clearInterval(heartbeat)
    signal.removeEventListener('abort', stop)
    signal.throwIfAborted()
    if (code === 4004 || invalidSession) client.invalidate()
    if (reset || [4004, 4006, 4007].includes(code) || (code >= 4900 && code <= 4913)) this.#save(undefined)
    if ([4001, 4002, 4010, 4011, 4012, 4013, 4014, 4914, 4915].includes(code)) throw new QQApiError(code)
    return { code, delay: code === 4008 ? 60_000 : invalidSession ? 3000 : undefined }
  }
}
