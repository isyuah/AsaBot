import { Badge, Button, Card, CardHeader, cn, ErrorState, Skeleton } from '@asabot/panel-ui'
import {
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  GitPullRequestArrow,
  Inbox,
  MessagesSquare,
  Route,
  TriangleAlert,
  Webhook,
} from 'lucide-react'
import type { CenterView, Section, Tab } from './model.ts'
import { Records, useRecords } from './records.tsx'

export function Overview({
  view,
  open,
  create,
  inspect,
}: {
  view: CenterView
  open: (tab: Tab) => void
  create: (section: Section) => void
  inspect: (id: string) => void
}) {
  const query = useRecords()
  const { sources, rules, groups, legacy } = view.config
  const counts = query.data?.counts ?? {}
  const total = Object.values(counts).reduce((a, b) => a + b, 0)
  const attempts = (counts.sent ?? 0) + (counts.partial ?? 0) + (counts.failed ?? 0)
  const metrics = [
    { label: '收到通知', value: total, icon: Inbox, tone: 'text-accent-soft-fg' },
    {
      label: '全部送达率',
      value: attempts ? `${Math.round((100 * (counts.sent ?? 0)) / attempts)}%` : '—',
      icon: CheckCircle2,
      tone: 'text-success',
    },
    { label: '未匹配', value: counts.unmatched ?? 0, icon: GitPullRequestArrow, tone: 'text-fg-2' },
    {
      label: '投递异常',
      value: (counts.failed ?? 0) + (counts.partial ?? 0),
      icon: TriangleAlert,
      tone: 'text-warning',
    },
  ]
  const inputs = sources.filter((s) => s.enabled).length + view.publishers.length
  const active = rules.filter((r) => r.enabled).length
  const original = legacy && view.legacyTargets.length > 0
  const first = !inputs && !rules.length && !original
  const steps = [
    {
      section: 'sources',
      title: '接入消息来源',
      icon: Webhook,
      detail: inputs ? `${inputs} 个已配置来源` : '创建 Webhook 或接入插件',
      ready: !!inputs,
    },
    {
      section: 'rules',
      title: '配置路由规则',
      icon: Route,
      detail: active ? `${active} 条规则已启用` : '匹配条件并指定接收会话',
      ready: !!active,
    },
    {
      section: 'groups',
      title: '管理目标组',
      icon: MessagesSquare,
      detail: groups.length ? `${groups.length} 个可复用目标组` : '将常用会话组合起来',
      ready: !!groups.length,
    },
  ] as const
  return (
    <div className="space-y-5">
      {first && (
        <Card className="relative flex flex-wrap items-center justify-between gap-5 overflow-hidden bg-linear-to-r from-accent-soft/80 to-surface px-6 py-6">
          <div className="flex items-center gap-4">
            <div className="hidden size-12 shrink-0 items-center justify-center rounded-xl border border-accent/15 bg-surface text-accent-soft-fg shadow-card sm:flex">
              <Webhook className="size-6" />
            </div>
            <div>
              <h2 className="text-base font-semibold tracking-tight">接收第一条通知</h2>
              <p className="mt-1 text-[13px] leading-5 text-fg-2">
                绑定来源凭据，再用路由规则指定机器人和接收会话。
              </p>
            </div>
          </div>
          <Button variant="primary" onClick={() => create('sources')}>
            新建消息来源
            <ArrowRight className="size-4" />
          </Button>
        </Card>
      )}
      {original && (
        <Card className="flex flex-wrap items-center gap-3 p-4 text-[13px]">
          <Badge tone="info">原有 Webhook</Badge>
          <span className="flex-1 text-fg-2">
            未绑定来源的旧请求按原配置投递到 {view.legacyTargets.length} 个会话。
          </span>
          <Button size="sm" onClick={() => open('sources')}>
            管理来源
          </Button>
        </Card>
      )}
      <Card className="overflow-hidden">
        <div className="flex items-center justify-between px-5 pt-4">
          <h2 className="text-[13.5px] font-semibold">通知概况</h2>
          <span className="text-xs text-fg-2">近 24 小时</span>
        </div>
        {query.error ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        ) : !query.data ? (
          <Skeleton className="m-5 h-16" />
        ) : (
          <div className="grid grid-cols-2 gap-y-5 py-5 sm:grid-cols-4">
            {metrics.map(({ label, icon: Icon, value, tone }) => (
              <div key={label} className="border-border px-5 even:border-l sm:not-first:border-l">
                <div className="flex items-center gap-2 text-[12.5px] text-fg-2">
                  <Icon className={cn('size-4', tone)} />
                  {label}
                </div>
                <div className="mt-1.5 text-2xl font-semibold tracking-tight tabular">{value}</div>
              </div>
            ))}
          </div>
        )}
      </Card>
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_310px]">
        <Records inspect={inspect} more={() => open('records')} />
        <Card className="row-start-1 xl:col-start-2">
          <CardHeader title="接入与路由" />
          <div className="divide-y divide-border px-5">
            {steps.map(({ section, title, icon: Icon, detail, ready }) => (
              <button
                key={section}
                type="button"
                onClick={() => open(section)}
                className="group flex w-full cursor-pointer items-center gap-3 py-3.5 text-left"
              >
                <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-surface-2 text-fg-2 transition-colors group-hover:bg-accent-soft group-hover:text-accent-soft-fg">
                  <Icon className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] font-medium">{title}</span>
                  <span className="mt-0.5 block text-xs text-fg-2">{detail}</span>
                </span>
                {ready ? (
                  <CheckCircle2 className="size-4 text-success" />
                ) : (
                  <ChevronRight className="size-4 text-fg-3" />
                )}
              </button>
            ))}
          </div>
        </Card>
      </div>
    </div>
  )
}
