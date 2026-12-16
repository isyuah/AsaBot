import {
  Badge,
  Button,
  Dialog,
  ErrorState,
  Field,
  Input,
  Select,
  Sheet,
  Skeleton,
  Textarea,
  type Tone,
} from '@asabot/panel-ui'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { FlaskConical, Send } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api.ts'
import { timeText } from '../../lib/management.ts'
import {
  type CenterView,
  example,
  fields,
  levelNames,
  logKey,
  type NotificationResult,
  operators,
  owner,
  type Preview,
  type PreviewInput,
  type RenderedMessage,
  type RuleTrace,
  sourceOptions,
  useCredentials,
} from './model.ts'
import { More } from './resources.tsx'

const results: Record<RuleTrace['result'], [string, Tone]> = {
  matched: ['命中', 'success'],
  miss: ['未命中', 'neutral'],
  ignore: ['忽略', 'warning'],
  disabled: ['已停用', 'neutral'],
  skipped: ['已跳过', 'neutral'],
  error: ['异常', 'danger'],
}
export function Trace({ items }: { items: RuleTrace[] }) {
  return (
    <section className="space-y-2">
      <h3 className="font-semibold">匹配过程</h3>
      {!items.length && <p className="text-[13px] text-fg-2">还没有路由规则。</p>}
      {items.map((item) => {
        const [label, tone] = results[item.result]
        return (
          <div
            key={item.name}
            className="space-y-1.5 rounded-xl border border-border px-3.5 py-3 text-[13px]"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-medium">{item.name}</span>
              <Badge tone={tone}>{label}</Badge>
            </div>
            {item.reason && <p className="wrap-anywhere text-fg-2">{item.reason}</p>}
            {item.checks.map((check) => {
              const ok = check.matched
              const value =
                check.field === 'level'
                  ? (Object.entries(levelNames).find(([key]) => key === check.value)?.[1] ?? check.value)
                  : check.value
              return (
                <div key={check.position} className="flex gap-2 text-xs leading-5 text-fg-2">
                  <span className={ok ? 'text-success' : 'text-danger'}>{ok ? '通过' : '未通过'}</span>
                  <span className="min-w-0 flex-1 break-all">
                    {[fields[check.field], check.path, operators[check.op], value].filter(Boolean).join(' ')}
                  </span>
                </div>
              )
            })}
          </div>
        )
      })}
    </section>
  )
}
export function MessageBody({ message }: { message: RenderedMessage }) {
  return (
    <div className="space-y-1 rounded-lg bg-surface-2 p-3 text-[13px] leading-5 wrap-anywhere text-fg-2">
      <p className="whitespace-pre-wrap">{message.body}</p>
      {message.image && <p>图片 · {message.image}</p>}
      {message.link && (
        <p className="text-accent-soft-fg">
          {message.button || '查看详情'} · {message.link}
        </p>
      )}
    </div>
  )
}
export function Simulator({
  view,
  draft = false,
  templateId,
  initial,
  close,
  inspect,
}: {
  view: CenterView
  draft?: boolean
  templateId?: string
  initial?: string
  close: () => void
  inspect: (id: string) => void
}) {
  const client = useQueryClient()
  const credentials = useCredentials()
  const options = sourceOptions(view)
  if (view.legacyTargets.length && view.config.legacy)
    options.push({ value: 'legacy', label: '原有 Webhook' })
  if (!options.some((item) => item.value === 'plugin:example'))
    options.push({ value: 'plugin:example', label: '模拟插件 · example' })
  const [source, setSource] = useState(
    initial ??
      options.find((opt) => !view.config.sources.some((s) => s.id === opt.value && !s.enabled))?.value ??
      'plugin:example',
  )
  const selected = view.config.sources.find((s) => s.id === source)
  const preset = selected?.preset ?? 'json'
  const [credential, setCredential] = useState('')
  const [eventType, setEventType] = useState('release')
  const [json, setJson] = useState(() => JSON.stringify(example(preset), null, 2))
  const [confirm, setConfirm] = useState(false)
  const payload = (): PreviewInput => {
    let parsed: unknown
    try {
      parsed = JSON.parse(json)
    } catch {
      throw new Error('请检查示例 JSON 的引号和逗号')
    }
    return { source, credentialId: credential || selected?.credentials[0], eventType, payload: parsed }
  }
  const preview = useMutation({
    mutationFn: () =>
      api.ext<Preview>(owner, 'POST', '/preview', { ...payload(), config: view.config, templateId }),
    meta: { silent: true },
  })
  const send = useMutation({
    mutationFn: () =>
      api.ext<NotificationResult>(owner, 'POST', '/test', {
        ...payload(),
        revision: view.revision,
        targets: preview.data?.destinations.map((d) => d.target),
      }),
    onSuccess: (result) => {
      void client.invalidateQueries({ queryKey: logKey })
      inspect(result.id)
    },
  })
  const data = preview.data
  return (
    <Sheet
      open
      onOpenChange={close}
      title={templateId ? '预览模板' : '测试路由'}
      subtitle={
        draft ? '使用当前草稿模拟，保存后可发送测试消息。' : '模拟只预览匹配结果，脚本状态也会保持原值。'
      }
      className="w-[min(760px,calc(100vw-1rem))]"
    >
      <div className="space-y-5 p-4 text-sm sm:p-6">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="模拟来源" htmlFor="sim-source">
            <Select
              id="sim-source"
              className="w-full"
              options={options}
              value={source}
              onValueChange={(value) => {
                setSource(value)
                setCredential('')
                preview.reset()
                setJson(
                  JSON.stringify(
                    example(view.config.sources.find((s) => s.id === value)?.preset ?? 'json'),
                    null,
                    2,
                  ),
                )
              }}
            />
          </Field>
          {selected && (
            <Field label="模拟凭据" htmlFor="sim-key">
              {credentials.error ? (
                <ErrorState error={credentials.error} onRetry={() => void credentials.refetch()} />
              ) : !credentials.data ? (
                <Skeleton className="h-9" />
              ) : (
                <Select
                  className="w-full"
                  id="sim-key"
                  value={credential || selected.credentials[0]}
                  options={selected.credentials.map((id) => ({
                    value: id,
                    label: credentials.data.items.find((c) => c.id === id)?.label ?? '已撤销',
                  }))}
                  onValueChange={(value) => {
                    setCredential(value)
                    preview.reset()
                  }}
                />
              )}
            </Field>
          )}
          {preset === 'github' && (
            <Field label="GitHub 事件" htmlFor="github-event">
              <Input
                id="github-event"
                value={eventType}
                onChange={(e) => {
                  setEventType(e.target.value)
                  preview.reset()
                }}
              />
            </Field>
          )}
        </div>
        <Field label="请求正文" htmlFor="sim-json">
          <Textarea
            className="min-h-52 font-mono text-[13px]"
            id="sim-json"
            spellCheck={false}
            value={json}
            onChange={(e) => {
              setJson(e.target.value)
              preview.reset()
            }}
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" loading={preview.isPending} onClick={() => preview.mutate()}>
            <FlaskConical className="size-4" />
            模拟运行
          </Button>
          {!draft && !!data?.destinations.length && !data.error && (
            <Button disabled={selected?.enabled === false} onClick={() => setConfirm(true)}>
              <Send className="size-4" />
              发送测试消息
            </Button>
          )}
        </div>
        {preview.error && (
          <p role="alert" className="text-[13px] text-danger">
            {preview.error.message}
          </p>
        )}
        {data && (
          <>
            <More title="标准化后的通知">
              <pre className="max-h-64 overflow-auto text-xs whitespace-pre-wrap wrap-anywhere">
                {JSON.stringify(data.event, null, 2)}
              </pre>
            </More>
            {data.examples ? (
              data.examples.map(({ platform, message }) => (
                <section className="space-y-2" key={platform}>
                  <h3 className="font-semibold">{platform || '默认正文'}</h3>
                  <MessageBody message={message} />
                </section>
              ))
            ) : (
              <>
                <Trace items={data.trace} />
                <section className="space-y-3">
                  <h3 className="font-semibold">目标预览 · {data.destinations.length}</h3>
                  {!data.destinations.length && <p className="text-[13px] text-fg-2">本次没有投递目标。</p>}
                  {data.destinations.map((item) => (
                    <div key={item.target} className="space-y-2">
                      <p className="break-all font-mono text-[13px]">{item.target}</p>
                      <p className="text-xs text-fg-2">
                        {item.rule} ·{' '}
                        {item.suppressed ??
                          (item.due > Date.parse(data.event.time) ? timeText(item.due) : '立即发送')}
                      </p>
                      {item.warning && <p className="text-xs text-warning">{item.warning}</p>}
                      <MessageBody message={item.message} />
                    </div>
                  ))}
                </section>
              </>
            )}
          </>
        )}
      </div>
      <Dialog
        open={confirm}
        onOpenChange={setConfirm}
        title="发送测试消息？"
        description="将用当前样例重新匹配并立即向真实会话发送，跳过去重、限流与延时策略。"
        footer={
          <>
            <Button onClick={() => setConfirm(false)}>取消</Button>
            <Button variant="primary" loading={send.isPending} onClick={() => send.mutate()}>
              确认发送
            </Button>
          </>
        }
      />
    </Sheet>
  )
}
