/** 通知服务、路由及控制台共用的数据契约。 */
export type NotificationLevel = 'debug' | 'info' | 'warning' | 'error' | 'critical'
export interface NotificationInput {
  title?: string
  content: string
  level?: NotificationLevel
  category?: string
  tags?: string[]
  data?: Record<string, unknown>
  /** 同一来源下用于投递去重的业务标识。 */
  key?: string
}
export interface NotificationEvent extends Required<Omit<NotificationInput, 'key'>> {
  source: string
  sourceName: string
  credentialId?: string
  time: string
}
export interface NotificationResult {
  id: string
  status: RecordStatus
  delivered: number
  failed: number
  pending: number
}
export interface NotificationService {
  publish(input: NotificationInput): Promise<NotificationResult>
}
export type Preset = 'json' | 'gotify' | 'github' | 'grafana' | 'kuma'
export interface Source {
  id: string
  name: string
  enabled: boolean
  preset: Preset
  credentials: string[]
  mapping: Partial<Record<'title' | 'content' | 'level' | 'category' | 'tags' | 'key', string>>
}
export interface TargetGroup {
  id: string
  name: string
  targets: string[]
}
export interface Template {
  id: string
  name: string
  body: string
  format: 'text' | 'markdown'
  variants: Record<string, string>
  image?: string
  link?: string
  button?: string
}
export type Field =
  | 'source'
  | 'credentialId'
  | 'title'
  | 'content'
  | 'category'
  | 'tags'
  | 'level'
  | 'data'
  | 'weekday'
  | 'time'
export type Operator =
  | 'eq'
  | 'neq'
  | 'in'
  | 'contains'
  | 'start'
  | 'end'
  | 'regex'
  | 'any'
  | 'all'
  | 'gt'
  | 'lt'
  | 'gte'
  | 'lte'
  | 'exists'
  | 'between'
export interface Condition {
  field: Field
  path?: string
  op: Operator
  value: string
}
export interface Conditions {
  mode: 'all' | 'any'
  items: Condition[]
}
export interface Rule {
  id: string
  name: string
  enabled: boolean
  mode: 'all' | 'any'
  conditions: Conditions[]
  action: 'send' | 'ignore' | 'script'
  stop: boolean
  groups: string[]
  targets: string[]
  template?: string
  script?: string
  policy?: {
    dedup?: number
    limit?: number
    window?: number
    quiet?: string
    batch?: number
    digest?: string
    retries?: number
  }
}
export interface RoutingConfig {
  sources: Source[]
  groups: TargetGroup[]
  templates: Template[]
  rules: Rule[]
  legacy: boolean
}
export interface RoutingSnapshot {
  revision: number
  config: RoutingConfig
}
export interface RuleTrace {
  name: string
  checks: (Condition & { position: string; matched: boolean })[]
  result: 'disabled' | 'miss' | 'ignore' | 'matched' | 'skipped' | 'error'
  reason?: string
}
export interface RenderedMessage {
  body: string
  format: Template['format']
  image?: string
  link?: string
  button?: string
}
export interface Destination {
  target: string
  rule: string
  ruleId: string
  message: RenderedMessage
  due: number
  suppressed?: string
  warning?: string
}
export interface Preview {
  event: NotificationEvent
  examples?: { platform: string; message: RenderedMessage }[]
  trace: RuleTrace[]
  destinations: Destination[]
  error?: string
}
export type RecordStatus = 'sent' | 'partial' | 'failed' | 'pending' | 'ignored' | 'unmatched' | 'suppressed'
export type DeliveryStatus = 'sent' | 'failed' | 'sending' | 'pending' | 'unknown' | 'partial' | 'suppressed'
export interface DeliveryView extends Destination {
  id: number
  status: DeliveryStatus
  attempts: number
  error?: string
  receipt?: string
}
export interface LogSummary extends NotificationResult {
  source: string
  title: string
  time: number
  test: boolean
}
export interface LogDetail extends LogSummary {
  trace: RuleTrace[]
  deliveries: DeliveryView[]
  error?: string
}
export interface HistoryPage {
  items: LogSummary[]
  total: number
  counts: Partial<Record<RecordStatus, number>>
}
export interface PreviewInput {
  source: string
  credentialId?: string
  payload: unknown
  eventType?: string
}
export interface CenterView extends RoutingSnapshot {
  timezone: string
  publishers: string[]
  versions: { revision: number; time: number }[]
  legacyTargets: string[]
}
