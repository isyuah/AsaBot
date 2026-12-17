import { Cron } from 'croner'
import { RE2JS } from 're2js'
import { parseTarget } from '../../core/target.ts'
import type {
  Condition,
  NotificationEvent,
  Preview,
  RenderedMessage,
  RoutingConfig,
  Rule,
  Template,
} from './contracts.ts'
import { levels, NotificationError, valuesOf } from './schema.ts'
import { runScript, type ScriptEngine, type ScriptResult } from './script.ts'
import { field } from './sources.ts'

function localTime(date: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const part = (name: string) => parts.find((p) => p.type === name)?.value ?? ''
  return {
    weekday: String(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(part('weekday')) + 1),
    time: `${part('hour')}:${part('minute')}`,
  }
}
function between(value: string, range: string) {
  const start = range.slice(0, 5),
    end = range.slice(6)
  return start <= end ? value >= start && value < end : value >= start || value < end
}
function nextClock(at: string, time: number, timezone: string) {
  const hour = Number(at.slice(0, 2)),
    minute = Number(at.slice(3))
  const next = new Cron(`${minute} ${hour} * * *`, { paused: true, timezone }).nextRun(new Date(time))
  if (!next) throw new NotificationError('无法计算下次投递时间')
  return next.getTime()
}
function dueAt(policy: Rule['policy'], now: number, timezone: string) {
  if (!policy) return now
  let due = now + (policy.batch ?? 0) * 1000
  if (policy.digest) due = nextClock(policy.digest, now, timezone)
  if (policy.quiet && between(localTime(new Date(due), timezone).time, policy.quiet))
    due = nextClock(policy.quiet.slice(6), due, timezone)
  return due
}
function matches(item: Condition, event: NotificationEvent, local: ReturnType<typeof localTime>) {
  const { op, value } = item
  const raw =
    item.field === 'data'
      ? field(event.data, item.path ?? '')
      : item.field === 'weekday' || item.field === 'time'
        ? local[item.field]
        : event[item.field]
  if (op === 'exists') return raw !== undefined && raw !== null
  if (raw == null) return false
  const text = typeof raw === 'object' ? JSON.stringify(raw) : String(raw)
  switch (op) {
    case 'eq':
      return text === value
    case 'neq':
      return text !== value
    case 'in':
      return valuesOf(value).includes(text)
    case 'start':
      return text.startsWith(value)
    case 'end':
      return text.endsWith(value)
    case 'contains':
      return text.includes(value)
    case 'regex':
      return RE2JS.compile(value).matcher(text).find()
    case 'any':
      return valuesOf(value).some((tag) => event.tags.includes(tag))
    case 'all':
      return valuesOf(value).every((tag) => event.tags.includes(tag))
    case 'between':
      return between(text, value)
    default: {
      const ordered: readonly string[] = levels
      const rank = (v: string) => (item.field === 'level' ? ordered.indexOf(v) : Number(v))
      const a = rank(text),
        b = rank(value)
      if (!Number.isFinite(a) || !text.trim()) return false
      if (op === 'gt') return a > b
      if (op === 'lt') return a < b
      if (op === 'gte') return a >= b
      return a <= b
    }
  }
}
function combine(mode: 'all' | 'any', values: boolean[]) {
  return mode === 'all' ? values.every(Boolean) : values.some(Boolean)
}
function interpolate(input: string, event: NotificationEvent) {
  let size = 0
  return input
    .replace(/\{\{\s*([\p{L}\p{N}_.-]+)\s*\}\}/gu, (_, path: string) => {
      const item = field(event, path)
      const value = item == null ? '' : typeof item === 'object' ? JSON.stringify(item) : String(item)
      size += value.length
      if (size > 20000) throw new NotificationError('模板输出超过 20000 字符')
      return value
    })
    .trim()
}
function link(input: string | undefined, event: NotificationEvent) {
  if (!input) return
  const value = interpolate(input, event)
  if (!value) return
  const url = URL.parse(value)
  if (url?.protocol !== 'https:' || url.username || url.password)
    throw new NotificationError('链接和图片需要 HTTPS 地址')
  return url.href
}
export function render(event: NotificationEvent, platform: string, template?: Template): RenderedMessage {
  const variant =
    template && Object.hasOwn(template.variants, platform) ? template.variants[platform] : undefined
  const body = template
    ? interpolate(variant ?? template.body, event)
    : [event.title ? `【${event.title}】` : '', event.content].filter(Boolean).join('\n')
  if (!body || body.length > 20204) throw new NotificationError('请检查模板正文和变量')
  return {
    body,
    format: template?.format ?? 'text',
    image: link(template?.image, event),
    link: link(template?.link, event),
    button: template?.button ? interpolate(template.button, event) : undefined,
  }
}
function destinations(config: RoutingConfig, rule: Rule, override: ScriptResult) {
  const targets = new Set<string>()
  for (const name of override.targets ?? [...rule.groups, ...rule.targets]) {
    if (rule.targets.includes(name)) {
      targets.add(name)
      continue
    }
    const group = config.groups.find((g) => g.id === name) ?? config.groups.find((g) => g.name === name)
    if (!group) throw new NotificationError(`找不到目标组 ${name}`)
    for (const target of group.targets) targets.add(target)
  }
  if (!targets.size) throw new NotificationError('规则缺少通知目标')
  return targets
}
export interface RoutingContext {
  timezone: string
  engine?: ScriptEngine
  readState: (id: string) => string
  credentialName: (id: string) => string
}
export function route(event: NotificationEvent, config: RoutingConfig, context: RoutingContext) {
  const now = Date.parse(event.time)
  const local = localTime(new Date(now), context.timezone)
  const preview: Preview = { event, trace: [], destinations: [] }
  const states = new Map<string, string>()
  const seen = new Set<string>()
  const deadline = Date.now() + 100
  let stopped = false
  for (const rule of config.rules) {
    const name = rule.name
    if (!rule.enabled || stopped) {
      preview.trace.push({ name, checks: [], result: stopped ? 'skipped' : 'disabled' })
      continue
    }
    const checks: Preview['trace'][number]['checks'] = []
    const groups = rule.conditions.map((group, i) =>
      combine(
        group.mode,
        group.items.map((item, j) => {
          const matched = matches(item, event, local)
          let value = item.value
          if (item.field === 'source')
            value = valuesOf(value)
              .map((id) => config.sources.find((s) => s.id === id)?.name ?? id)
              .join('、')
          if (item.field === 'credentialId') value = valuesOf(value).map(context.credentialName).join('、')
          checks.push({ ...item, value, position: `${i + 1}.${j + 1}`, matched })
          return matched
        }),
      ),
    )
    if (groups.length && !combine(rule.mode, groups)) {
      preview.trace.push({ name, checks, result: 'miss' })
      continue
    }
    try {
      let override: ScriptResult = {}
      if (rule.action === 'script' && rule.script && context.engine) {
        const script = runScript(context.engine, rule.script, event, context.readState(rule.id), deadline)
        states.set(rule.id, script.state)
        override = script.result
        if (override.action === 'skip') {
          preview.trace.push({ name, checks, result: 'miss', reason: '脚本跳过' })
          continue
        }
      }
      stopped = rule.stop
      if (rule.action === 'ignore' || override.action === 'ignore') {
        preview.trace.push({ name, checks, result: 'ignore' })
        continue
      }
      const templateId = override.template ?? rule.template
      const template =
        config.templates.find((t) => t.id === templateId) ??
        config.templates.find((t) => t.name === templateId)
      if (templateId && !template) throw new NotificationError(`找不到模板 ${templateId}`)
      const due = dueAt(rule.policy, now, context.timezone)
      const messageEvent = {
        ...event,
        title: override.title ?? event.title,
        content: override.content ?? event.content,
      }
      let duplicates = 0
      for (const target of destinations(config, rule, override)) {
        if (seen.has(target)) {
          duplicates++
          continue
        }
        seen.add(target)
        if (seen.size > 100) throw new NotificationError('单条通知超过 100 个不同会话')
        preview.destinations.push({
          target,
          rule: name,
          ruleId: rule.id,
          due,
          message: render(messageEvent, parseTarget(target).platform, template),
        })
      }
      preview.trace.push({
        name,
        checks,
        result: 'matched',
        reason: duplicates ? `已合并 ${duplicates} 个重复目标` : undefined,
      })
    } catch (error) {
      const reason = error instanceof NotificationError ? error.message : '规则执行失败'
      preview.trace.push({ name, checks, result: 'error', reason })
      preview.error = `${name} · ${reason}`
      preview.destinations = []
      states.clear()
      break
    }
  }
  return { preview, states }
}
