import { createUuid } from '@asabot/panel-ui'
import { useQuery } from '@tanstack/react-query'
import type {
  CenterView,
  Condition,
  Conditions,
  Field,
  Operator,
  Preset,
  RoutingConfig,
  Rule,
  Source,
  TargetGroup,
  Template,
} from '../../../../src/plugins/notifications/contracts.ts'
import { api } from '../../lib/api.ts'

export type {
  CenterView,
  Condition,
  Conditions,
  DeliveryView,
  Destination,
  Field,
  HistoryPage,
  LogDetail,
  LogSummary,
  NotificationResult,
  Operator,
  Preset,
  Preview,
  PreviewInput,
  RenderedMessage,
  RoutingConfig,
  RoutingSnapshot,
  Rule,
  RuleTrace,
  Source,
  TargetGroup,
  Template,
} from '../../../../src/plugins/notifications/contracts.ts'
export const owner = 'webhook-inbox'
export const configKey = ['notifications', 'config']
export const logKey = ['notifications', 'records']
export const getCenter = () => api.ext<CenterView>(owner, 'GET', '/config')
export function useCredentials() {
  return useQuery({ queryKey: ['pluginCredentials', owner], queryFn: () => api.pluginCredentials(owner) })
}
export function endpoint(source: Source) {
  return `${location.origin}/plugins/${owner}/in/${source.id}`
}
export const presets: Record<Preset, string> = {
  json: '通用 JSON',
  gotify: 'Gotify',
  github: 'GitHub',
  grafana: 'Grafana',
  kuma: 'Uptime Kuma',
}
export const collections = { sources: '消息来源', rules: '路由规则', groups: '目标组', templates: '消息模板' }
export type Section = keyof typeof collections
export const tabs = { overview: '概览', ...collections, records: '投递记录' }
export type Tab = keyof typeof tabs
export const fields: Record<Field, string> = {
  source: '消息来源',
  credentialId: '入站凭据',
  title: '标题',
  content: '正文',
  category: '分类',
  tags: '标签',
  level: '级别',
  data: 'JSON 字段',
  weekday: '星期',
  time: '时间段',
}
export const operators: Record<Operator, string> = {
  eq: '等于',
  neq: '不等于',
  in: '属于',
  contains: '包含',
  start: '开头是',
  end: '结尾是',
  regex: '匹配正则',
  any: '含任意',
  all: '含全部',
  gt: '大于',
  gte: '不低于',
  lt: '小于',
  lte: '不高于',
  exists: '存在',
  between: '在区间内',
}
export const levelNames = { debug: '调试', info: '信息', warning: '警告', error: '错误', critical: '严重' }
export function choices<T extends string>(names: Record<T, string>) {
  return (Object.keys(names) as T[]).map((value) => ({ value, label: names[value] }))
}
export function sourceOptions(view: CenterView) {
  return [
    ...view.config.sources.map((s) => ({ value: s.id, label: s.name })),
    ...view.publishers.map((name) => ({ value: `plugin:${name}`, label: `插件 · ${name}` })),
  ]
}
export function condition(field: Field = 'source'): Condition {
  if (field === 'time') return { field, op: 'between', value: '22:00-08:00' }
  if (field === 'weekday') return { field, op: 'in', value: '1,2,3,4,5' }
  if (field === 'level') return { field, op: 'gte', value: 'warning' }
  return { field, op: field === 'tags' ? 'any' : 'eq', value: '' }
}
export function group(): Conditions {
  return { mode: 'all', items: [condition()] }
}
export type Draft =
  | { section: 'sources'; item: Source }
  | { section: 'rules'; item: Rule }
  | { section: 'groups'; item: TargetGroup }
  | { section: 'templates'; item: Template }
export function draft(section: Section, config: RoutingConfig, id?: string): Draft {
  const defaults = { id: id ?? createUuid(), name: '' }
  switch (section) {
    case 'sources':
      return {
        section,
        item: config.sources.find((s) => s.id === id) ?? {
          ...defaults,
          enabled: true,
          preset: 'json',
          mapping: {},
          credentials: [],
        },
      }
    case 'groups':
      return { section, item: config.groups.find((g) => g.id === id) ?? { ...defaults, targets: [] } }
    case 'templates':
      return {
        section,
        item: config.templates.find((t) => t.id === id) ?? {
          ...defaults,
          format: 'text',
          body: '{{title}}\n{{content}}',
          variants: {},
        },
      }
    case 'rules':
      return {
        section,
        item: config.rules.find((r) => r.id === id) ?? {
          ...defaults,
          enabled: true,
          mode: 'all',
          conditions: [],
          action: 'send',
          targets: [],
          groups: [],
          stop: true,
        },
      }
  }
}
export function upsert(config: RoutingConfig, entry: Draft): RoutingConfig {
  const rows = config[entry.section]
  const values = rows.some((row) => row.id === entry.item.id)
    ? rows.map((row) => (row.id === entry.item.id ? entry.item : row))
    : [...rows, entry.item]
  return { ...config, [entry.section]: values }
}
export function replace<T>(items: T[], index: number, next: T) {
  return items.map((item, i) => (i === index ? next : item))
}
export function toggle(list: string[], value: string) {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value]
}
export function example(preset: Preset) {
  switch (preset) {
    case 'json':
      return {
        title: '磁盘空间不足',
        content: '数据盘使用率达到 95%',
        category: 'server',
        level: 'critical',
        tags: ['disk', 'production'],
        data: { hostname: 'ali', usage: 95 },
      }
    case 'github':
      return {
        action: 'published',
        repository: { full_name: 'team/project' },
        release: { name: '稳定版', body: '修复了通知延迟问题。' },
      }
    case 'gotify':
      return { title: '签到', message: '本次签到成功', priority: 5 }
    case 'grafana':
      return {
        status: 'firing',
        title: 'CPU 使用率过高',
        message: '持续 5 分钟超过阈值',
        commonLabels: { severity: 'critical', alertname: 'HighCPU' },
      }
    case 'kuma':
      return { monitor: { name: '主页' }, heartbeat: { status: 0 }, msg: '服务响应超时' }
  }
}
