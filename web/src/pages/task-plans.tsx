import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Select,
  Sheet,
  Skeleton,
  type Tone,
} from '@asabot/panel-ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
  RefreshCw,
  SkipForward,
  Trash2,
  Zap,
} from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { ApiError, api } from '../lib/api.ts'
import { navigate } from '../lib/router.tsx'
import type { PlanAction, TaskPlan, TaskPlanDetail, TaskState } from '../lib/types.ts'

const planStates = { active: '运行中', paused: '已暂停', completed: '已结束' }
const skipReasons: Record<string, string> = {
  manual: '手动跳过',
  disabled: '目标已停用',
  overlap: '执行重叠',
  superseded: '已合并',
  limit: '超出补跑次数',
  maxAge: '超出补跑时限',
  misfire: '错过触发',
}
const actionNames = {
  pause: '暂停',
  resume: '恢复',
  skipNext: '跳过下次',
  runNow: '立即执行',
  removePlan: '移除计划',
}
const actionIcons = { pause: Pause, resume: Play, skipNext: SkipForward, runNow: Zap, removePlan: Trash2 }
type States = Record<TaskState, { label: string; tone: Tone }>
interface ViewProps {
  plugin: string | null
  planId: string | null
  showDetail: boolean
  openTask: (id: string) => void
  states: States
}

function duration(ms: number) {
  if (!ms) return '0 秒'
  if (ms % 86400000 === 0) return `${ms / 86400000} 天`
  if (ms % 3600000 === 0) return `${ms / 3600000} 小时`
  if (ms % 60000 === 0) return `${ms / 60000} 分钟`
  return `${ms / 1000} 秒`
}

function zone(plan: TaskPlan) {
  return 'cron' in plan.schedule ? plan.schedule.timezone : 'UTC'
}
function time(plan: TaskPlan, at: number) {
  return new Date(at).toLocaleString('zh-CN', { hour12: false, timeZone: zone(plan) })
}
function rule(plan: TaskPlan) {
  return 'cron' in plan.schedule ? plan.schedule.cron : `每 ${duration(plan.schedule.every)}`
}
function showPlan(id?: string) {
  const search = new URLSearchParams(window.location.search)
  if (id) search.set('plan', id)
  else search.delete('plan')
  navigate(`/tasks?${search}`)
}

function Pager({
  total,
  page,
  size,
  onChange,
}: {
  total: number
  page: number
  size: number
  onChange: (page: number) => void
}) {
  return (
    <div className="mt-3 flex items-center gap-2 text-xs text-fg-3">
      <span className="mr-auto">
        共 {total} 条 · 第 {page + 1} 页
      </span>
      <Button
        size="icon"
        variant="secondary"
        aria-label="上一页"
        disabled={!page}
        onClick={() => onChange(page - 1)}
      >
        <ChevronLeft className="size-4" />
      </Button>
      <Button
        size="icon"
        variant="secondary"
        aria-label="下一页"
        disabled={(page + 1) * size >= total}
        onClick={() => onChange(page + 1)}
      >
        <ChevronRight className="size-4" />
      </Button>
    </div>
  )
}

export function TaskPlansView({ plugin, planId, showDetail, openTask, states }: ViewProps) {
  const [page, setPage] = useState(0)
  const [state, setState] = useState('all')
  const filters = {
    limit: '25',
    offset: String(page * 25),
    ...(state === 'all' ? {} : { state }),
    ...(plugin ? { plugin } : {}),
  }
  const list = useQuery({
    queryKey: ['task-plans', 'list', filters],
    queryFn: () => api.taskPlans(filters),
    refetchInterval: 15000,
  })
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Select
          aria-label="计划状态"
          value={state}
          onValueChange={(value) => {
            setState(value)
            setPage(0)
          }}
          options={[
            { value: 'all', label: '全部状态' },
            ...Object.entries(planStates).map(([value, label]) => ({ value, label })),
          ]}
        />
        {plugin && (
          <Button
            variant="secondary"
            onClick={() => {
              setPage(0)
              navigate('/tasks?view=plans')
            }}
          >
            {plugin} · 清除筛选
          </Button>
        )}
        <Button
          className="ml-auto"
          variant="secondary"
          loading={list.isFetching}
          onClick={() => void list.refetch()}
        >
          <RefreshCw className="size-3.5" />
          刷新
        </Button>
      </div>
      {list.error ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : !list.data ? (
        <Skeleton className="h-56" />
      ) : (
        <>
          <Card className="overflow-hidden">
            {!list.data.items.length ? (
              <EmptyState
                icon={<CalendarClock />}
                title={state === 'all' && !plugin ? '暂无周期计划' : '没有匹配的计划'}
              />
            ) : (
              <div className="divide-y divide-border text-[13px]">
                <div className="hidden grid-cols-[1.4fr_1fr_0.7fr_1fr_1fr] gap-4 bg-surface-2 px-5 py-3 text-fg-3 lg:grid">
                  <span>计划 / 插件</span>
                  <span>规则 / 时区</span>
                  <span>状态</span>
                  <span>上次执行</span>
                  <span>下次触发</span>
                </div>
                {list.data.items.map((plan) => (
                  <button
                    key={plan.id}
                    type="button"
                    onClick={() => showPlan(plan.id)}
                    className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-5 py-4 text-left hover:bg-surface-2 lg:grid-cols-[1.4fr_1fr_0.7fr_1fr_1fr]"
                  >
                    <span className="min-w-0">
                      <span className="block truncate font-medium text-fg">{plan.name}</span>
                      <span className="block truncate text-xs text-fg-3" title={plan.key}>
                        {plan.plugin} · {plan.key}
                      </span>
                    </span>
                    <span className="col-span-2 min-w-0 break-words text-fg-2 lg:col-span-1">
                      <span className="font-mono">{rule(plan)}</span>
                      <span className="ml-2 text-xs text-fg-3 lg:ml-0 lg:block">{zone(plan)}</span>
                    </span>
                    <span className="col-start-2 row-start-1 lg:col-auto lg:row-auto">
                      <Badge
                        tone={
                          plan.blockedReason ? 'warning' : plan.state === 'active' ? 'success' : 'neutral'
                        }
                      >
                        {plan.blockedReason ?? planStates[plan.state]}
                      </Badge>
                    </span>
                    <span className="col-span-2 text-fg-2 lg:col-span-1">
                      <span className="lg:hidden">上次执行 · </span>
                      {plan.lastResult ? states[plan.lastResult.state].label : '暂无记录'}
                      {plan.lastResult && (
                        <span className="ml-2 text-xs text-fg-3 lg:ml-0 lg:block">
                          {time(plan, plan.lastResult.time)}
                        </span>
                      )}
                    </span>
                    <span className="col-span-2 text-fg-2 tabular-nums lg:col-span-1">
                      <span className="lg:hidden">下次触发 · </span>
                      {plan.state === 'active' && plan.nextAt !== undefined
                        ? time(plan, plan.nextAt)
                        : planStates[plan.state]}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </Card>
          <Pager page={page} size={25} total={list.data.total} onChange={setPage} />
        </>
      )}
      {planId && showDetail && <PlanSheet key={planId} id={planId} openTask={openTask} states={states} />}
    </>
  )
}

function PlanSheet({
  id,
  openTask,
  states,
}: {
  id: string
  openTask: ViewProps['openTask']
  states: States
}) {
  const [page, setPage] = useState(0)
  const detail = useQuery({
    queryKey: ['task-plans', id],
    queryFn: () => api.taskPlan(id),
    refetchInterval: 15000,
  })
  const instances = useQuery({
    queryKey: ['task-plans', id, 'instances', page],
    queryFn: () => api.planInstances(id, page * 10),
    refetchInterval: 15000,
  })
  const plan = detail.data
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) showPlan()
      }}
      title={plan?.name ?? '周期计划'}
      subtitle={plan?.plugin}
    >
      <div className="space-y-6 p-5 text-[13px]">
        {detail.error ? (
          <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
        ) : !plan ? (
          <Skeleton className="h-56" />
        ) : (
          <>
            <PlanActions plan={plan} />
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-3">
              {Object.entries({
                逻辑键: plan.key,
                规则: rule(plan),
                时区: zone(plan),
                错过触发:
                  plan.misfire.mode === 'skip'
                    ? '跳过'
                    : `${plan.misfire.mode === 'latest' ? '合并至最近一次' : `补跑最近 ${plan.misfire.limit} 次`}${plan.misfire.maxAge !== undefined ? ` · 限 ${duration(plan.misfire.maxAge)}` : ''}`,
                允许延误: duration(plan.tolerance),
                执行重叠:
                  plan.overlap === 'skip'
                    ? '跳过'
                    : plan.overlap === 'queueLatest'
                      ? '只保留最新一次'
                      : `最多 ${plan.maxConcurrent} 个并行`,
                '计划 ID': plan.id,
              }).map(([label, value]) => (
                <div key={label} className="contents">
                  <dt className="text-fg-3">{label}</dt>
                  <dd className="break-all">{value}</dd>
                </div>
              ))}
            </dl>
            <section>
              <h3 className="mb-2 font-medium">
                {plan.state === 'paused' ? '恢复后预计触发' : '未来触发时间'} · {zone(plan)}
              </h3>
              {plan.preview.length ? (
                plan.preview.map((at) => (
                  <div className="py-0.5 text-fg-2 tabular-nums" key={at}>
                    {time(plan, at)}
                  </div>
                ))
              ) : (
                <p className="text-fg-3">没有后续触发</p>
              )}
            </section>
            <section>
              <h3 className="mb-2 font-medium">执行实例</h3>
              {instances.error ? (
                <ErrorState error={instances.error} onRetry={() => void instances.refetch()} />
              ) : !instances.data ? (
                <Skeleton className="h-24" />
              ) : !instances.data.total ? (
                <p className="text-fg-3">暂无执行记录</p>
              ) : (
                <>
                  {instances.data.items.map((task) => (
                    <button
                      key={task.id}
                      type="button"
                      onClick={() => openTask(task.id)}
                      className="flex w-full cursor-pointer flex-wrap items-center gap-2 border-b border-border py-3 text-left hover:text-accent"
                    >
                      <span>{task.occurrence?.trigger === 'manual' ? '手动' : '自动'}</span>
                      <span className="mr-auto tabular-nums">{time(plan, task.runAt)}</span>
                      <Badge tone={states[task.state].tone}>{states[task.state].label}</Badge>
                      <ChevronRight className="size-4" />
                    </button>
                  ))}
                  {instances.data.total > 10 && (
                    <Pager page={page} size={10} total={instances.data.total} onChange={setPage} />
                  )}
                </>
              )}
            </section>
            {!!plan.skips.length && (
              <section>
                <h3 className="mb-2 font-medium">最近跳过</h3>
                {plan.skips.map((skip) => (
                  <div key={`${skip.from}-${skip.through}-${skip.reason}`} className="py-1 text-fg-2">
                    {time(plan, skip.from)}
                    {skip.through !== skip.from && ` 至 ${time(plan, skip.through)}`} ·{' '}
                    {skipReasons[skip.reason] ?? skip.reason}
                  </div>
                ))}
              </section>
            )}
          </>
        )}
      </div>
    </Sheet>
  )
}

function PlanActions({ plan }: { plan: TaskPlanDetail }) {
  const client = useQueryClient()
  const [confirm, setConfirm] = useState<{
    operation: PlanAction
    version: number
    requestId?: string
  } | null>(null)
  const refresh = () => void client.invalidateQueries({ queryKey: ['task-plans'] })
  const action = useMutation({
    mutationFn: ({ operation, version, requestId }: NonNullable<typeof confirm>) =>
      api.planAction(plan.id, operation, version, requestId),
    onSuccess: (_, input) => {
      setConfirm(null)
      if (input.operation === 'removePlan') showPlan()
      toast.success(input.operation === 'runNow' ? '已创建手动实例' : '周期计划已更新')
      refresh()
      void client.invalidateQueries({ queryKey: ['tasks'] })
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409) {
        setConfirm(null)
        refresh()
      }
      toast.error(error.message)
    },
  })
  const operations: PlanAction[] =
    plan.state === 'active' ? ['pause', 'skipNext'] : plan.state === 'paused' ? ['resume'] : []
  operations.push('runNow', 'removePlan')
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Badge tone={plan.state === 'active' ? 'success' : 'neutral'}>{planStates[plan.state]}</Badge>
        <span className="text-warning">{plan.blockedReason}</span>
      </div>
      {confirm ? (
        <div className="space-y-2">
          <p>
            {confirm.operation === 'removePlan'
              ? '移除计划并取消排队和等待重试的实例？'
              : confirm.operation === 'skipNext'
                ? '跳过下一次触发？'
                : '创建独立的手动实例，保留原定触发时间？'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={action.isPending}
              onClick={() => setConfirm(null)}
            >
              取消
            </Button>
            <Button size="sm" loading={action.isPending} onClick={() => action.mutate(confirm)}>
              确认{actionNames[confirm.operation]}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {operations.map((operation) => {
            const Icon = actionIcons[operation]
            return (
              <Button
                key={operation}
                size="sm"
                variant="secondary"
                disabled={action.isPending || (!!plan.blockedReason && operation === 'runNow')}
                onClick={() => {
                  const input = {
                    operation,
                    version: plan.version,
                    requestId: operation === 'runNow' ? crypto.randomUUID() : undefined,
                  }
                  if (operation === 'pause' || operation === 'resume') action.mutate(input)
                  else setConfirm(input)
                }}
              >
                <Icon className="size-3.5" />
                {actionNames[operation]}
              </Button>
            )
          })}
        </div>
      )}
    </div>
  )
}
