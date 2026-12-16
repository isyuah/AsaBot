import { createHmac } from 'node:crypto'
import type { PluginCredentialInfo, PluginCredentials } from '../../core/plugin/credentials.ts'
import { constantTimeEqual } from '../../core/utils/security.ts'
import type { NotificationEvent, Preset, Source } from './contracts.ts'
import { check, NotificationError, notificationSchema } from './schema.ts'

export const maxBody = 64 * 1024
export async function readJson(request: Request, limit = maxBody) {
  const bytes = await readBody(request, limit)
  return decode(bytes)
}
export async function readBody(request: Request, limit = maxBody) {
  const reader = request.body?.getReader()
  if (!reader) throw new NotificationError('缺少请求正文')
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return Buffer.concat(chunks, size)
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      throw new NotificationError('请求正文过大', 413)
    }
    chunks.push(value)
  }
}
export function decode(bytes: Buffer): unknown {
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new NotificationError('请求需要 UTF-8 JSON')
  }
  checkDepth(value, 0)
  return value
}
function checkDepth(value: unknown, depth: number) {
  if (!value || typeof value !== 'object') return
  if (depth >= 64) throw new NotificationError('JSON 嵌套超过 64 层')
  for (const child of Object.values(value)) checkDepth(child, depth + 1)
}
export function authenticate(
  credentials: PluginCredentials,
  request: Request,
  format: Preset,
  bytes: Buffer,
  allowed?: string[],
): PluginCredentialInfo {
  const filter = { group: 'ingest' }
  let matched: PluginCredentialInfo | undefined
  if (format === 'github') {
    const signature = request.headers.get('x-hub-signature-256') ?? ''
    for (const { value, ...info } of credentials.readAll(filter)) {
      const digest = createHmac('sha256', value).update(bytes).digest('hex')
      if (constantTimeEqual(signature, `sha256=${digest}`)) matched = info
    }
  } else {
    matched = credentials.bearer(request, filter)
    if (!matched && format === 'gotify')
      matched = credentials.match(
        request.headers.get('x-gotify-key') ?? new URL(request.url).searchParams.get('token'),
        filter,
      )
  }
  if (!matched || (allowed && !allowed.includes(matched.id))) throw new NotificationError('入站凭据无效', 401)
  return matched
}

export function field(value: unknown, path: string): unknown {
  if (path === '$') return value
  let cursor = value
  for (const key of path.split('.')) {
    if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, key)) return undefined
    cursor = Reflect.get(cursor, key)
  }
  return cursor
}
function text(value: unknown) {
  return typeof value === 'string' ? value : undefined
}
function preset(format: Preset, body: Record<string, unknown>, eventType?: string): Record<string, unknown> {
  const { title, content, category, level, tags, key, message } = body
  switch (format) {
    case 'json':
      return {
        title,
        content,
        category,
        level,
        tags,
        key,
        data: body.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data : body,
      }
    case 'gotify': {
      const priority = typeof body.priority === 'number' ? body.priority : 0
      return {
        title,
        content: message,
        level: priority >= 8 ? 'critical' : priority >= 5 ? 'warning' : 'info',
      }
    }
    case 'github': {
      const kind = eventType || 'github'
      const repo = text(field(body, 'repository.full_name'))
      const item = body.release ?? body.pull_request ?? body.issue ?? body.workflow_run ?? body.head_commit
      const heading =
        text(field(item, 'title')) ||
        text(field(item, 'name')) ||
        text(field(item, 'tag_name')) ||
        text(body.ref) ||
        text(body.action)
      const detail =
        text(field(item, 'body')) ||
        text(field(item, 'message')) ||
        text(field(item, 'conclusion')) ||
        text(body.zen)
      return {
        title: [repo, kind, heading].filter(Boolean).join(' · ').slice(0, 200),
        content:
          [detail, field(item, 'html_url') ?? field(item, 'url') ?? body.compare]
            .filter(Boolean)
            .join('\n') ||
          heading ||
          kind,
        category: kind,
        tags: [repo, text(body.action)].filter(Boolean),
        level: field(item, 'conclusion') === 'failure' ? 'error' : 'info',
      }
    }
    case 'grafana': {
      const name = field(body, 'commonLabels.alertname') ?? field(body, 'alerts.0.labels.alertname')
      const severity = field(body, 'commonLabels.severity') ?? field(body, 'alerts.0.labels.severity')
      const resolved = body.status === 'resolved'
      return {
        title: title ?? name,
        content:
          message ||
          field(body, 'alerts.0.annotations.description') ||
          field(body, 'alerts.0.annotations.summary') ||
          name,
        category: body.status,
        tags: [name, severity].filter(Boolean),
        level: resolved ? 'info' : severity === 'critical' ? 'critical' : 'warning',
      }
    }
    case 'kuma': {
      const down = field(body, 'heartbeat.status') === 0
      return {
        title: field(body, 'monitor.name'),
        content: body.msg ?? field(body, 'heartbeat.msg'),
        category: down ? 'down' : field(body, 'heartbeat.status') === 1 ? 'up' : 'monitor',
        level: down ? 'error' : 'info',
      }
    }
  }
}
export interface Incoming {
  event: NotificationEvent
  key?: string
}
export function normalize(
  payload: unknown,
  source: Pick<Source, 'id' | 'name' | 'preset' | 'mapping'>,
  credentialId?: string,
  eventType?: string,
): Incoming {
  const object = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
  if (!object && source.preset !== 'json') throw new NotificationError('此接入格式需要 JSON 对象')
  const body: Record<string, unknown> = object
    ? (payload as Record<string, unknown>)
    : { value: payload, ...(typeof payload === 'string' && { content: payload }) }
  const mapped =
    source.id === 'legacy'
      ? { title: body.title, content: source.preset === 'gotify' ? body.message : body.content }
      : preset(source.preset, body, eventType)
  for (const [key, path] of Object.entries(source.mapping)) {
    const value = field(payload, path)
    if (value === undefined) continue
    if (key === 'tags') mapped[key] = typeof value === 'string' ? value.split(',') : value
    else mapped[key] = typeof value === 'string' ? value : JSON.stringify(value)
  }
  const { key, ...input } = check(notificationSchema, { data: body, ...mapped })
  return {
    key,
    event: {
      ...input,
      source: source.id,
      sourceName: source.name,
      credentialId,
      time: new Date().toISOString(),
    },
  }
}
export function pluginInput(plugin: string, payload: unknown): Incoming {
  checkDepth(payload, 0)
  const { key, ...input } = check(notificationSchema, payload)
  if (Buffer.byteLength(JSON.stringify(input)) > maxBody) throw new NotificationError('通知超过 64 KiB', 413)
  return {
    key,
    event: { ...input, source: `plugin:${plugin}`, sourceName: plugin, time: new Date().toISOString() },
  }
}
