import { RE2JS } from 're2js'
import { z } from 'zod'
import { formatTarget, parseTarget } from '../../core/target.ts'
import type { Condition, RoutingConfig } from './contracts.ts'

export class NotificationError extends Error {
  constructor(message: string, status: 400 | 401 | 404 | 409 | 413 | 503 = 400) {
    super(message)
    this.status = status
  }
  readonly status: 400 | 401 | 404 | 409 | 413 | 503
}
export function check<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (parsed.success) return parsed.data
  const issue = parsed.error.issues[0]
  throw new NotificationError([issue?.path.join('.'), issue?.message].filter(Boolean).join(' · '))
}
export const levels = ['debug', 'info', 'warning', 'error', 'critical'] as const
export const notificationSchema = z.strictObject({
  title: z.string().trim().max(200).default(''),
  content: z.string({ error: '请提供正文或配置正文字段映射' }).trim().min(1, '请提供消息正文').max(20000),
  level: z.enum(levels).default('info'),
  category: z.string().trim().max(120).default(''),
  tags: z.array(z.string().trim().min(1).max(120)).max(64).default([]),
  data: z.record(z.string(), z.json()).default({}),
  key: z.string().trim().min(1).max(256).optional(),
})
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)
const named = { id, name: z.string().trim().min(1, '请填写名称').max(80) }
const path = z
  .string()
  .trim()
  .max(240)
  .regex(/^(?:\$|[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*)$/u, '字段路径示例为 alert.labels.name')
const targets = z
  .array(
    z
      .string()
      .trim()
      .max(768)
      .transform((text, ctx) => {
        try {
          const target = parseTarget(text)
          if (target.selfId) return formatTarget(target)
        } catch {
          ctx.addIssue({ code: 'custom', message: '会话地址格式无效' })
          return z.NEVER
        }
        ctx.addIssue({
          code: 'custom',
          message: '请选择具体机器人账号，或使用 platform:selfId:group:id 格式',
        })
        return z.NEVER
      }),
  )
  .max(100)
const clock = '(?:[01][0-9]|2[0-3]):[0-5][0-9]'
const range = new RegExp(`^${clock}-${clock}$`)
const comparisons = ['gt', 'lt', 'gte', 'lte']
function validCondition(c: Condition) {
  if (c.field === 'data' && !c.path) return false
  if (c.op === 'exists') return true
  if (!c.value.trim()) return false
  if (['in', 'any', 'all'].includes(c.op) && !valuesOf(c.value).length) return false
  if (c.field === 'time') return c.op === 'between' && range.test(c.value)
  if (c.op === 'between') return false
  if (c.field === 'tags') return ['any', 'all'].includes(c.op)
  if (c.op === 'any' || c.op === 'all') return false
  if (c.op === 'regex') {
    try {
      RE2JS.compile(c.value)
      return true
    } catch {
      return false
    }
  }
  if (comparisons.includes(c.op))
    return c.field === 'level' ? levels.some((level) => level === c.value) : Number.isFinite(Number(c.value))
  return true
}
const condition = z
  .strictObject({
    field: z.enum([
      'source',
      'credentialId',
      'title',
      'content',
      'category',
      'tags',
      'level',
      'data',
      'weekday',
      'time',
    ]),
    path: path.optional(),
    op: z.enum([
      'eq',
      'neq',
      'in',
      'contains',
      'start',
      'end',
      'regex',
      'any',
      'all',
      'gt',
      'lt',
      'gte',
      'lte',
      'exists',
      'between',
    ]),
    value: z.string().max(500),
  })
  .refine(validCondition, '请检查匹配值、字段路径、正则或时间段（22:00-08:00）')
const mode = z.enum(['all', 'any'])
const policy = z
  .strictObject({
    dedup: z.int().min(1).max(604800).optional(),
    limit: z.int().min(1).max(10000).optional(),
    window: z.int().min(1).max(86400).optional(),
    quiet: z
      .string()
      .regex(range, '免打扰时间段示例为 22:00-08:00')
      .refine((v) => v.slice(0, 5) !== v.slice(6), '起止时间不能相同')
      .optional(),
    batch: z.int().min(1).max(86400).optional(),
    digest: z
      .string()
      .regex(new RegExp(`^${clock}$`), '汇总时间示例为 09:00')
      .optional(),
    retries: z.int().min(0).max(5).optional(),
  })
  .refine((p) => !(p.digest && p.batch), '请在定时汇总和按秒合并中选择一种')
const body = z.string().trim().min(1, '请填写模板正文').max(20000)
export const routingSchema = z.strictObject({
  sources: z
    .array(
      z.strictObject({
        ...named,
        enabled: z.boolean(),
        preset: z.enum(['json', 'github', 'gotify', 'grafana', 'kuma']),
        credentials: z.array(id).min(1, '请选择入站凭据').max(100),
        mapping: z.partialRecord(z.enum(['title', 'content', 'category', 'level', 'tags', 'key']), path),
      }),
    )
    .max(100),
  groups: z.array(z.strictObject({ ...named, targets: targets.min(1, '请至少添加一个会话') })).max(100),
  templates: z
    .array(
      z.strictObject({
        ...named,
        body,
        format: z.enum(['text', 'markdown']),
        variants: z.record(id, body),
        image: z.string().max(2048).optional(),
        link: z.string().max(2048).optional(),
        button: z.string().max(80).optional(),
      }),
    )
    .max(100),
  rules: z
    .array(
      z.strictObject({
        ...named,
        enabled: z.boolean(),
        mode,
        conditions: z.array(z.strictObject({ mode, items: z.array(condition).min(1).max(20) })).max(10),
        action: z.enum(['send', 'ignore', 'script']),
        stop: z.boolean(),
        groups: z.array(id).max(100),
        targets,
        template: id.optional(),
        script: z.string().max(16384).optional(),
        policy: policy.optional(),
      }),
    )
    .max(200),
  legacy: z.boolean(),
}) satisfies z.ZodType<RoutingConfig>

export function validateConfig(config: RoutingConfig) {
  for (const items of [config.sources, config.groups, config.templates, config.rules]) {
    if (
      new Set(items.map((item) => item.id)).size !== items.length ||
      new Set(items.map((item) => item.name)).size !== items.length
    )
      throw new NotificationError('同一列表中的名称和 ID 需要唯一')
  }
  const credentials = config.sources.flatMap((s) => s.credentials)
  if (new Set(credentials).size !== credentials.length)
    throw new NotificationError('每个入站凭据只能绑定一个来源')
  for (const source of config.sources)
    if (source.id === 'legacy') throw new NotificationError('该来源 ID 已保留')
  for (const template of config.templates) {
    for (const address of [template.image, template.link]) {
      if (!address || address.includes('{{')) continue
      const url = URL.parse(address)
      if (url?.protocol !== 'https:' || url.username || url.password)
        throw new NotificationError(`${template.name} · 图片和链接需使用 HTTPS 地址`)
    }
  }
  for (const rule of config.rules) {
    const invalid = (message: string) => new NotificationError(`${rule.name} · ${message}`)
    if (rule.action === 'send' && !rule.groups.length && !rule.targets.length)
      throw invalid('请至少选择一个通知目标')
    if (rule.action === 'script' && !rule.script?.trim()) throw invalid('请填写脚本')
    if (rule.template && !config.templates.some((t) => t.id === rule.template))
      throw invalid('引用的模板不存在，请先调整规则')
    if (rule.groups.some((key) => !config.groups.some((g) => g.id === key)))
      throw invalid('引用的目标组不存在，请先调整规则')
    for (const group of rule.conditions)
      for (const item of group.items) {
        if (item.field === 'source' && ['eq', 'in', 'neq'].includes(item.op))
          for (const key of valuesOf(item.value))
            if (key !== 'legacy' && !key.startsWith('plugin:') && !config.sources.some((s) => s.id === key))
              throw invalid('引用的来源不存在，请先调整规则')
      }
  }
}
export function valuesOf(value: string) {
  return value
    .split(/[,，]/)
    .map((v) => v.trim())
    .filter(Boolean)
}
export const simulationSchema = z.strictObject({
  source: z.string().max(160),
  credentialId: id.optional(),
  payload: z.json(),
  eventType: z.string().max(100).optional(),
})
export const saveSchema = z.strictObject({ revision: z.int().nonnegative(), config: routingSchema })
