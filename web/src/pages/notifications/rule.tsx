import { Button, ErrorState, Field, Input, Segmented, Select, Skeleton, Switch } from '@asabot/panel-ui'
import { Plus, X } from 'lucide-react'
import { lazy, Suspense } from 'react'
import {
  type CenterView,
  type Condition,
  choices,
  condition,
  type Field as FieldName,
  fields,
  group,
  levelNames,
  type Operator,
  operators,
  type Rule,
  replace,
  sourceOptions,
  useCredentials,
} from './model.ts'
import { Checks, More, Targets } from './resources.tsx'

const Script = lazy(() => import('./script.tsx'))
const modes = choices({ all: '全部满足', any: '任意满足' })
const actions = choices({ send: '发送通知', ignore: '忽略', script: 'JavaScript' })
const exampleScript = `export default function route(event, state) {
  state.count = (state.count ?? 0) + 1
  if (event.level === 'debug') return { action: 'skip' }
  return { title: event.title, content: event.content }
}`
const days = ['一', '二', '三', '四', '五', '六', '日'].map((day, i) => ({
  value: String(i + 1),
  label: `周${day}`,
}))
function operations(field: FieldName): Operator[] {
  switch (field) {
    case 'source':
    case 'credentialId':
      return ['eq', 'in', 'neq']
    case 'tags':
      return ['any', 'all']
    case 'time':
      return ['between']
    case 'weekday':
      return ['in']
    case 'level':
      return ['eq', 'gte', 'lte', 'gt', 'lt', 'neq']
    case 'data':
      return ['eq', 'neq', 'exists', 'in', 'contains', 'start', 'end', 'regex', 'gt', 'gte', 'lt', 'lte']
    default:
      return ['eq', 'neq', 'in', 'contains', 'start', 'end', 'regex']
  }
}
function Predicate({
  item,
  view,
  change,
  remove,
}: {
  item: Condition
  view: CenterView
  change: (next: Condition) => void
  remove: () => void
}) {
  const query = useCredentials()
  const options =
    item.field === 'source'
      ? sourceOptions(view)
      : item.field === 'credentialId'
        ? (query.data?.items.filter((c) => c.active).map((c) => ({ value: c.id, label: c.label })) ?? [])
        : item.field === 'level'
          ? choices(levelNames)
          : item.field === 'weekday'
            ? days
            : undefined
  const update = (value: string) => change({ ...item, value })
  const placeholder =
    item.field === 'time'
      ? '22:00-08:00'
      : ['all', 'any', 'in'].includes(item.op)
        ? '多个值用逗号分隔'
        : item.op === 'regex'
          ? '正则表达式'
          : '匹配值'
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Select
          className="w-32 grow"
          aria-label="条件字段"
          value={item.field}
          options={choices(fields)}
          onValueChange={(field) => change(condition(field))}
        />
        <Select
          className="w-28 grow"
          aria-label="匹配方式"
          value={item.op}
          options={operations(item.field).map((value) => ({ value, label: operators[value] }))}
          onValueChange={(op) => change({ ...item, op, value: options ? '' : item.value })}
        />
        {item.field === 'data' && (
          <Input
            className="w-28 grow font-mono"
            aria-label="JSON 字段路径"
            placeholder="alert.usage"
            value={item.path ?? ''}
            onChange={(e) => change({ ...item, path: e.target.value })}
          />
        )}
        <Button size="icon-sm" variant="ghost" aria-label="移除条件" onClick={remove}>
          <X className="size-3.5" />
        </Button>
      </div>
      {item.op !== 'exists' &&
        (item.field === 'credentialId' && query.isPending ? (
          <Skeleton className="h-9" />
        ) : item.field === 'credentialId' && query.error ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        ) : options ? (
          options.length ? (
            item.op === 'in' ? (
              <Checks
                options={options}
                selected={item.value.split(',').filter(Boolean)}
                onChange={(ids) => update(ids.join(','))}
              />
            ) : (
              <Select
                aria-label="匹配值"
                className="w-full"
                placeholder="选择匹配值"
                value={item.value || undefined}
                options={options}
                onValueChange={update}
              />
            )
          ) : (
            <p className="text-xs text-fg-2">
              {item.field === 'credentialId' ? '请先添加入站凭据' : '请先配置消息来源或启用提交通知的插件'}
            </p>
          )
        ) : (
          <Input
            aria-label="匹配值"
            value={item.value}
            placeholder={placeholder}
            onChange={(e) => update(e.target.value)}
          />
        ))}
    </div>
  )
}
function PolicyFields({
  item,
  patch,
  zone,
}: {
  item: Rule
  patch: (next: Partial<Rule>) => void
  zone: string
}) {
  const policy = item.policy ?? {}
  const options = {
    dedup: ['相同消息去重（秒）', '如 300'],
    limit: ['每个会话最多投递（条）', '如 5'],
    window: ['限流窗口（秒）', '60'],
    retries: ['离线或限流时自动重试（次）', '0 至 5'],
    batch: ['合并窗口（秒）', '如 60'],
    digest: ['每日汇总时间', '09:00'],
    quiet: ['免打扰时段', '22:00-08:00'],
  }
  return (
    <More
      title="降噪、定时汇总与重试"
      open={!!item.policy && Object.values(item.policy).some((v) => v !== undefined)}
    >
      <p className="text-xs leading-5 text-fg-2">
        按来源、规则和会话统计。时间采用 {zone}，免打扰期间延后发送。按秒合并与每日汇总二选一。
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        {(Object.keys(options) as (keyof typeof options)[]).map((key) => {
          const [label, placeholder] = options[key]
          const numeric = key !== 'digest' && key !== 'quiet'
          return (
            <Field key={key} label={label} htmlFor={`policy-${key}`}>
              <Input
                id={`policy-${key}`}
                type={numeric ? 'number' : 'text'}
                min={key === 'retries' ? 0 : 1}
                disabled={(key === 'digest' && !!policy.batch) || (key === 'batch' && !!policy.digest)}
                value={policy[key] ?? ''}
                placeholder={placeholder}
                onChange={(e) => {
                  const value = e.target.value
                  patch({
                    policy: { ...policy, [key]: value === '' ? undefined : numeric ? Number(value) : value },
                  })
                }}
              />
            </Field>
          )
        })}
      </div>
    </More>
  )
}
export function RuleFields({
  item,
  view,
  patch,
}: {
  item: Rule
  view: CenterView
  patch: (next: Partial<Rule>) => void
}) {
  const { conditions } = item
  const { groups, templates } = view.config
  return (
    <>
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">匹配条件</h3>
          {conditions.length > 1 && (
            <Segmented
              size="sm"
              value={item.mode}
              options={choices({ all: '满足所有组', any: '满足任一组' })}
              onChange={(mode) => patch({ mode })}
            />
          )}
        </div>
        {!conditions.length && (
          <p className="text-[13px] text-fg-2">当前匹配所有来源的通知。添加条件可限定范围。</p>
        )}
        {conditions.map((block, i) => {
          const setItems = (items: Condition[]) =>
            patch({
              conditions: items.length
                ? replace(conditions, i, { ...block, items })
                : conditions.filter((_, index) => index !== i),
            })
          return (
            <div key={String(i)} className="rounded-xl border border-border bg-surface-2/40 px-3.5 py-3">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <Segmented
                  size="sm"
                  value={block.mode}
                  options={modes}
                  onChange={(mode) => patch({ conditions: replace(conditions, i, { ...block, mode }) })}
                />
                <Button size="sm" variant="ghost" onClick={() => setItems([...block.items, condition()])}>
                  <Plus className="size-3.5" />
                  添加条件
                </Button>
              </div>
              <div className="space-y-3 divide-y divide-border [&>div:not(:first-child)]:pt-3">
                {block.items.map((row, j) => (
                  <Predicate
                    key={String(j)}
                    item={row}
                    view={view}
                    change={(next) => setItems(replace(block.items, j, next))}
                    remove={() => setItems(block.items.filter((_, idx) => idx !== j))}
                  />
                ))}
              </div>
            </div>
          )
        })}
        <Button size="sm" onClick={() => patch({ conditions: [...conditions, group()] })}>
          <Plus className="size-3.5" />
          {conditions.length ? '添加条件组' : '添加条件'}
        </Button>
      </section>
      <section className="space-y-4 border-t border-border pt-5">
        <h3 className="font-semibold">命中后</h3>
        <Segmented
          className="flex w-fit"
          options={actions}
          value={item.action}
          onChange={(action) =>
            patch({ action, script: action === 'script' ? (item.script ?? exampleScript) : item.script })
          }
        />
        {item.action === 'script' && (
          <Field
            label="路由脚本"
            hint="同步返回 { targets: ['目标组名'], template: '模板名', title, content }。省略项使用下方设置。返回 { action: 'skip' } 继续匹配，或 { action: 'ignore' } 忽略。state 在实际投递时保存，修改脚本会清空。"
          >
            <Suspense fallback={<Skeleton className="h-48" />}>
              <Script initial={item.script ?? ''} onChange={(script) => patch({ script })} />
            </Suspense>
          </Field>
        )}
        {item.action !== 'ignore' && (
          <>
            {groups.length > 0 && (
              <Field label="目标组">
                <Checks
                  selected={item.groups}
                  options={groups.map((g) => ({ value: g.id, label: g.name }))}
                  onChange={(groups) => patch({ groups })}
                />
              </Field>
            )}
            <Targets value={item.targets} onChange={(targets) => patch({ targets })} />
            <Field label="消息模板" htmlFor="rule-template">
              <Select
                id="rule-template"
                className="w-full"
                value={item.template ?? ''}
                onValueChange={(template) => patch({ template: template || undefined })}
                options={[
                  { value: '', label: '默认 · 标题与正文' },
                  ...templates.map((t) => ({ value: t.id, label: t.name })),
                ]}
              />
            </Field>
            <PolicyFields item={item} patch={patch} zone={view.timezone} />
          </>
        )}
        <div className="flex items-center justify-between gap-3">
          <label htmlFor="rule-stop">命中后停止匹配</label>
          <Switch id="rule-stop" checked={item.stop} onCheckedChange={(stop) => patch({ stop })} />
        </div>
        <p className="text-xs leading-5 text-fg-2">
          {item.stop
            ? '后续规则将跳过，保留之前已命中的目标。'
            : '继续匹配后续规则，同一会话只发送最先命中的内容。'}
        </p>
      </section>
    </>
  )
}
