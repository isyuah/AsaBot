import {
  Button,
  CopyButton,
  cn,
  ErrorState,
  Field,
  Input,
  Select,
  Skeleton,
  TargetListControl,
  Textarea,
} from '@asabot/panel-ui'
import { Check, ChevronDown, Plus, Trash2 } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { PluginCredentialsTab } from '../../components/plugin-credentials.tsx'
import { useTargetConfigOptions } from '../../lib/target-options.ts'
import {
  type CenterView,
  choices,
  endpoint,
  owner,
  presets,
  type Source,
  type Template,
  toggle,
  useCredentials,
} from './model.ts'

export function More({
  title,
  children,
  open = false,
}: {
  title: string
  children: ReactNode
  open?: boolean
}) {
  return (
    <details open={open} className="group/details rounded-xl border border-border">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-[13px] font-medium text-fg-2 transition-colors hover:text-fg [&::-webkit-details-marker]:hidden">
        {title}
        <ChevronDown className="size-4 motion-safe:transition-transform group-open/details:rotate-180" />
      </summary>
      <div className="space-y-4 border-t border-border p-4">{children}</div>
    </details>
  )
}
export function Checks({
  options,
  selected,
  onChange,
}: {
  options: { label: string; value: string; disabled?: boolean }[]
  selected: string[]
  onChange: (next: string[]) => void
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {options.map((option) => {
        const active = selected.includes(option.value)
        return (
          <button
            type="button"
            key={option.value}
            aria-pressed={active}
            disabled={option.disabled}
            onClick={() => onChange(toggle(selected, option.value))}
            className={cn(
              'inline-flex min-h-8 max-w-full cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-left text-[12.5px] wrap-anywhere transition-colors disabled:cursor-not-allowed disabled:opacity-50',
              active
                ? 'border-accent/25 bg-accent-soft text-accent-soft-fg'
                : 'border-border bg-surface text-fg-2 hover:bg-surface-2',
            )}
          >
            <span
              className={cn(
                'grid size-3.5 shrink-0 place-items-center rounded border',
                active ? 'border-accent bg-accent text-accent-fg' : 'border-border-strong',
              )}
            >
              {active && <Check className="size-3" strokeWidth={3} aria-hidden />}
            </span>
            {option.label}
          </button>
        )
      })}
    </div>
  )
}
export function Targets({ value, onChange }: { value: string[]; onChange: (value: string[]) => void }) {
  const resolve = useTargetConfigOptions()
  return (
    <Field label="机器人会话" hint="选择已有会话，或输入包含账号的地址，如 platform:selfId:group:id。">
      <TargetListControl value={value} onChange={onChange} options={resolve({ source: 'targets' })} />
    </Field>
  )
}
const mappingNames = {
  title: '标题',
  content: '正文',
  category: '分类',
  level: '级别',
  tags: '标签',
  key: '幂等键',
}
export function SourceFields({
  item,
  view,
  patch,
}: {
  item: Source
  view: CenterView
  patch: (value: Partial<Source>) => void
}) {
  const query = useCredentials()
  const used = new Map(
    view.config.sources
      .filter((s) => s.id !== item.id)
      .flatMap((s) => s.credentials.map((id) => [id, s.name] as const)),
  )
  const available = query.data?.items.filter((c) => c.active) ?? []
  const missing = item.credentials.filter((id) => !available.some((c) => c.id === id))
  const address = endpoint(item)
  const auth =
    item.preset === 'github'
      ? '在 GitHub 的 Secret 中填写所选凭据，正文类型选 application/json。'
      : item.preset === 'gotify'
        ? '支持 Bearer、X-Gotify-Key 和 token 查询参数。'
        : '在调用方设置 Authorization: Bearer <凭据>，发送 JSON 正文。'
  return (
    <>
      <Field label="接入格式" htmlFor="source-preset">
        <Select
          id="source-preset"
          className="w-full"
          value={item.preset}
          options={choices(presets)}
          onValueChange={(preset) => patch({ preset })}
        />
      </Field>
      <Field label="接收地址" hint={auth}>
        <div className="flex items-center gap-2 rounded-[10px] border border-border bg-surface-2/50 px-3 py-2">
          <span className="text-[11px] font-semibold text-accent-soft-fg">POST</span>
          <code className="min-w-0 flex-1 break-all text-xs">{address}</code>
          <CopyButton label="复制接收地址" value={address} />
        </div>
      </Field>
      <Field label="绑定凭据" required hint="可为同一来源选择多个凭据，路由时可分别匹配。">
        {query.error ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        ) : !query.data ? (
          <Skeleton className="h-10" />
        ) : (
          <>
            {!available.length && <p className="text-[13px] text-fg-2">请先在下方生成或导入入站凭据。</p>}
            <Checks
              selected={item.credentials}
              onChange={(credentials) => patch({ credentials })}
              options={[
                ...available.map((c) => ({
                  value: c.id,
                  label: used.has(c.id) ? `${c.label} · 已绑定 ${used.get(c.id)}` : c.label,
                  disabled: used.has(c.id),
                })),
                ...missing.map((id) => ({ value: id, label: `已撤销 · ${id.slice(0, 8)}` })),
              ]}
            />
          </>
        )}
      </Field>
      <More title="管理入站凭据" open={!!query.data && !available.length}>
        <PluginCredentialsTab name={owner} />
      </More>
      <More title="自定义字段映射" open={Object.keys(item.mapping).length > 0}>
        <p className="text-xs leading-5 text-fg-2">
          从原始 JSON 读取字段，如 alerts.0.labels.name。用 $ 读取整个值，留空时沿用预设。
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          {choices(mappingNames).map(({ value, label }) => (
            <Field key={value} label={label} htmlFor={`map-${value}`}>
              <Input
                id={`map-${value}`}
                value={item.mapping[value] ?? ''}
                placeholder={value === 'content' ? 'alert.message' : value}
                onChange={(e) =>
                  patch({ mapping: { ...item.mapping, [value]: e.target.value || undefined } })
                }
              />
            </Field>
          ))}
        </div>
      </More>
    </>
  )
}
export function TemplateFields({
  item,
  patch,
}: {
  item: Template
  patch: (value: Partial<Template>) => void
}) {
  const [platform, setPlatform] = useState('')
  const add = () => {
    patch({ variants: { ...item.variants, [platform.trim()]: item.body } })
    setPlatform('')
  }
  return (
    <>
      <Field label="消息格式" htmlFor="template-format">
        <Select
          className="w-full"
          id="template-format"
          value={item.format}
          onValueChange={(format) => patch({ format })}
          options={choices({ text: '纯文本', markdown: 'Markdown' })}
        />
      </Field>
      <Field label="模板正文" htmlFor="template-body" hint="可以使用 {{data.hostname}} 读取自定义字段。">
        <Textarea
          className="min-h-36 font-mono text-[13px]"
          id="template-body"
          value={item.body}
          onChange={(e) => patch({ body: e.target.value })}
        />
        <div className="flex flex-wrap gap-1">
          {['title', 'content', 'sourceName', 'level', 'category', 'time'].map((key) => (
            <Button
              key={key}
              size="sm"
              variant="ghost"
              className="px-1.5 font-mono text-xs text-accent-soft-fg"
              onClick={() => {
                const el = document.getElementById('template-body')
                if (el instanceof HTMLTextAreaElement) {
                  el.setRangeText(`{{${key}}}`, el.selectionStart, el.selectionEnd, 'end')
                  patch({ body: el.value })
                  el.focus()
                }
              }}
            >
              {`{{${key}}}`}
            </Button>
          ))}
        </div>
      </Field>
      <More title="图片与链接按钮" open={!!(item.image || item.link)}>
        <Field label="图片地址" htmlFor="template-image">
          <Input
            id="template-image"
            placeholder="https://"
            value={item.image ?? ''}
            onChange={(e) => patch({ image: e.target.value })}
          />
        </Field>
        <Field label="链接地址" htmlFor="template-link">
          <Input
            id="template-link"
            placeholder="https://"
            value={item.link ?? ''}
            onChange={(e) => patch({ link: e.target.value })}
          />
        </Field>
        <Field label="按钮文字" htmlFor="template-button">
          <Input
            id="template-button"
            placeholder="查看详情"
            value={item.button ?? ''}
            onChange={(e) => patch({ button: e.target.value })}
          />
        </Field>
      </More>
      <More title="按平台覆盖正文" open={!!Object.keys(item.variants).length}>
        {Object.entries(item.variants).map(([key, value]) => (
          <Field key={key} label={key} htmlFor={`variant-${key}`}>
            <div className="flex items-start gap-2">
              <Textarea
                id={`variant-${key}`}
                value={value}
                onChange={(e) => patch({ variants: { ...item.variants, [key]: e.target.value } })}
              />
              <Button
                variant="ghost"
                size="icon"
                aria-label={`移除 ${key}`}
                onClick={() => {
                  const variants = { ...item.variants }
                  delete variants[key]
                  patch({ variants })
                }}
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
          </Field>
        ))}
        <div className="flex gap-2">
          <Input
            aria-label="平台标识"
            placeholder="平台标识，如 telegram"
            value={platform}
            onChange={(e) => setPlatform(e.target.value)}
          />
          <Button disabled={!platform.trim() || Object.hasOwn(item.variants, platform.trim())} onClick={add}>
            <Plus className="size-4" />
            添加
          </Button>
        </div>
      </More>
    </>
  )
}
