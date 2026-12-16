import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage } from 'node:http'
import { z } from 'zod'
import type { QQClawConfig } from './config.ts'
import { type GatewayEvents, packet } from './gateway.ts'

const challenge = z.object({
  event_ts: z.string().regex(/^\d+$/),
  plain_token: z.string().regex(/^[\w=-]{1,1024}$/),
})
const maxBody = 16 * 1024 * 1024
export function webhookHandler({ appId, appSecret }: QQClawConfig, events: GatewayEvents) {
  // QQ uses the first 32 bytes of the repeated secret as an Ed25519 seed.
  const seed = Buffer.alloc(32, appSecret)
  const privateKey = createPrivateKey({
    format: 'der',
    type: 'pkcs8',
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
  })
  const publicKey = createPublicKey(privateKey)
  return async (req: IncomingMessage) => {
    if (req.url !== '/qq-claw' || req.method !== 'POST') return { status: 404 }
    if (req.headers['x-bot-appid'] !== appId) return { status: 403 }
    const chunks: Buffer[] = []
    let length = 0
    for await (const bytes of req.iterator({ destroyOnReturn: false })) {
      length += bytes.length
      if (length > maxBody) return { status: 413 }
      chunks.push(bytes)
    }
    const body = Buffer.concat(chunks)
    const { op, d, t, id } = packet.parse(JSON.parse(body.toString()))
    if (op === 13) {
      const { event_ts, plain_token } = challenge.parse(d)
      const signature = sign(null, Buffer.from(event_ts + plain_token), privateKey).toString('hex')
      return { status: 200, data: { plain_token, signature } }
    }
    const timestamp = req.headers['x-signature-timestamp']
    const signature = req.headers['x-signature-ed25519']
    if (
      typeof timestamp !== 'string' ||
      !/^\d+$/.test(timestamp) ||
      Math.abs(Date.now() - Number(timestamp) * 1000) > 300_000 ||
      typeof signature !== 'string' ||
      !/^[a-f\d]{128}$/i.test(signature) ||
      !verify(null, Buffer.concat([Buffer.from(timestamp), body]), publicKey, Buffer.from(signature, 'hex'))
    )
      return { status: 401 }
    if (op !== 0 || !t) return { status: 400 }
    events.receive(t, d, id ?? undefined)
    return { status: 200, data: { op: 12, d: 0 } }
  }
}

export async function webhook(
  config: QQClawConfig,
  events: GatewayEvents,
  signal: AbortSignal,
  user: unknown,
) {
  signal.throwIfAborted()
  const handle = webhookHandler(config, events)
  const server = createServer({ requestTimeout: 15000 }, (req, res) => {
    void handle(req).then(
      ({ status, data }) => {
        if (status !== 200) res.setHeader('connection', 'close')
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data))
      },
      () => res.writeHead(400).end(),
    )
  })
  try {
    server.listen(config.webhookPort, config.webhookHost)
    await once(server, 'listening', { signal })
    signal.throwIfAborted()
    events.ready(user)
    await once(server, 'close', { signal })
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
