import {
  Badge,
  Button,
  Card,
  CardHeader,
  Dialog,
  EmptyState,
  ErrorState,
  Input,
  Select,
  Sheet,
  Skeleton,
  type Tone,
} from '@asabot/panel-ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRight, ChevronLeft, ChevronRight, Inbox, RefreshCw, RotateCw, Search } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api.ts'
import { timeText } from '../../lib/management.ts'
import { type DeliveryView, type HistoryPage, type LogDetail, logKey, owner } from './model.ts'
import { MessageBody, Trace } from './preview.tsx'

const statusNames = {
  sent: '已送达',
  pending: '待投递',
  partial: '部分送达',
  failed: '失败',
  unmatched: '未匹配',
  ignored: '已忽略',
  suppressed: '已抑制',
}
const labels = { ...statusNames, sending: '发送中', unknown: '未确认' }
const tones: Record<keyof typeof labels, Tone> = {
  sent: 'success',
  pending: 'info',
  partial: 'warning',
  failed: 'danger',
  unmatched: 'neutral',
  ignored: 'neutral',
  suppressed: 'neutral',
  sending: 'info',
  unknown: 'warning',
}
function Status({ state }: { state: keyof typeof labels }) {
  return (
    <Badge dot tone={tones[state]}>
      {labels[state]}
    </Badge>
  )
}
export function useRecords(status = '', q = '', offset = 0) {
  const params = new URLSearchParams({ status, q, offset: String(offset) })
  return useQuery({
    queryKey: [...logKey, status, q, offset],
    queryFn: () => api.ext<HistoryPage>(owner, 'GET', `/records?${params}`),
    refetchInterval: 10000,
  })
}
export function Records({ inspect, more }: { inspect: (id: string) => void; more?: () => void }) {
  const [status, setStatus] = useState('')
  const [q, setQ] = useState('')
  const [offset, setOffset] = useState(0)
  const query = useRecords(status, q, offset)
  const page = query.data
  return (
    <div className="min-w-0 space-y-4">
      {!more && (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            className="min-w-40 flex-1 sm:max-w-80"
            aria-label="搜索记录"
            icon={<Search />}
            placeholder="搜索标题或来源"
            value={q}
            onChange={(e) => {
              setQ(e.target.value)
              setOffset(0)
            }}
          />
          <Select
            aria-label="记录状态"
            value={status}
            options={[
              { label: '全部状态', value: '' },
              ...Object.entries(statusNames).map(([value, label]) => ({ value, label })),
            ]}
            onValueChange={(v) => {
              setStatus(v)
              setOffset(0)
            }}
          />
          <Button variant="ghost" size="icon" aria-label="刷新记录" onClick={() => void query.refetch()}>
            <RefreshCw className="size-4" />
          </Button>
        </div>
      )}
      <Card className="overflow-hidden">
        {more && (
          <CardHeader
            title="最近投递"
            action={
              <Button variant="ghost" size="sm" onClick={more}>
                查看全部
                <ArrowRight className="size-3.5" />
              </Button>
            }
          />
        )}
        {query.error ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        ) : !page ? (
          <Skeleton className="m-4 h-44" />
        ) : !page.items.length ? (
          <EmptyState
            icon={<Inbox />}
            title={q || status ? '没有匹配的记录' : '还没有投递记录'}
            description={
              q || status ? '调整筛选条件后再试。' : '收到通知后，可在这里查看规则命中和送达情况。'
            }
          />
        ) : (
          <div className="divide-y divide-border">
            {page.items.slice(0, more ? 6 : 20).map((item) => (
              <button
                key={item.id}
                type="button"
                className="flex w-full cursor-pointer items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-surface-2/60 sm:px-5"
                onClick={() => inspect(item.id)}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-[13.5px] font-medium">
                    <span className="truncate">{item.title}</span>
                    {item.test && <Badge>测试</Badge>}
                  </div>
                  <div className="mt-1 truncate text-xs text-fg-2">
                    {item.source} · {timeText(item.time)}
                  </div>
                </div>
                {item.delivered + item.pending + item.failed > 0 && (
                  <span className="hidden text-xs text-fg-2 tabular sm:block">
                    {item.delivered} / {item.delivered + item.pending + item.failed} 送达
                  </span>
                )}
                <Status state={item.status} />
                <ChevronRight className="size-4 shrink-0 text-fg-3" />
              </button>
            ))}
          </div>
        )}
      </Card>
      {!more && page && (
        <div className="flex items-center justify-between text-xs text-fg-2">
          <span>共 {page.total} 条</span>
          <div className="flex items-center gap-2">
            <Button
              size="icon-sm"
              aria-label="上一页"
              disabled={!offset}
              onClick={() => setOffset(offset - 20)}
            >
              <ChevronLeft className="size-4" />
            </Button>
            {offset / 20 + 1}
            <Button
              size="icon-sm"
              aria-label="下一页"
              disabled={offset + 20 >= page.total}
              onClick={() => setOffset(offset + 20)}
            >
              <ChevronRight className="size-4" />
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
export function Detail({ id, close }: { id: string; close: () => void }) {
  const client = useQueryClient()
  const [retry, setRetry] = useState<DeliveryView>()
  const key = [...logKey, id]
  const path = `/records/${id}`
  const query = useQuery({
    queryKey: key,
    queryFn: () => api.ext<LogDetail>(owner, 'GET', path),
    refetchInterval: (query) => (query.state.data?.pending ? 3000 : false),
  })
  const resend = useMutation({
    mutationFn: (delivery: DeliveryView) =>
      api.ext<LogDetail>(owner, 'POST', `${path}/retry`, {
        item: delivery.id,
        confirm: delivery.status !== 'failed',
      }),
    onSuccess: (data) => {
      client.setQueryData(key, data)
      void client.invalidateQueries({ queryKey: logKey })
      setRetry(undefined)
    },
  })
  const record = query.data
  return (
    <Sheet
      open
      title="投递详情"
      subtitle={record && `${record.source} · ${timeText(record.time)}`}
      onOpenChange={close}
    >
      {query.error ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : !record ? (
        <Skeleton className="m-5 h-44" />
      ) : (
        <div className="space-y-6 p-5 text-sm">
          <div className="flex items-start justify-between gap-3">
            <h3 className="font-medium wrap-anywhere">{record.title}</h3>
            <Status state={record.status} />
          </div>
          <Trace items={record.trace} />
          {record.deliveries.map((item) => (
            <section key={item.id} className="space-y-2.5 border-t border-border pt-4">
              <div className="flex items-center justify-between gap-2">
                <span className="break-all font-mono text-[13px]">{item.target}</span>
                <Status state={item.status} />
              </div>
              <p className="text-xs text-fg-2">
                {item.rule} · {item.attempts} 次尝试{item.status === 'pending' && ` · ${timeText(item.due)}`}
              </p>
              <MessageBody message={item.message} />
              {item.receipt && <p className="break-all text-xs text-fg-2">回执 · {item.receipt}</p>}
              {item.error && <p className="text-[13px] text-fg-2">{item.error}</p>}
              {['failed', 'unknown', 'partial'].includes(item.status) && (
                <Button size="sm" onClick={() => setRetry(item)}>
                  <RotateCw className="size-3.5" />
                  重试此目标
                </Button>
              )}
            </section>
          ))}
        </div>
      )}
      <Dialog
        open={!!retry}
        onOpenChange={() => setRetry(undefined)}
        title="重新投递到此会话？"
        description={
          retry?.status === 'failed'
            ? retry.target
            : '部分内容可能已送达。请核对会话，重试会再次发送整条消息。'
        }
        footer={
          <>
            <Button onClick={() => setRetry(undefined)}>取消</Button>
            <Button
              variant="primary"
              loading={resend.isPending}
              onClick={() => retry && resend.mutate(retry)}
            >
              {retry?.status === 'failed' ? '确认重试' : '已核对，重新发送'}
            </Button>
          </>
        }
      />
    </Sheet>
  )
}
