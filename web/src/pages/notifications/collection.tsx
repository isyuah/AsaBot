import {
  Badge,
  Button,
  Card,
  CardHeader,
  CopyButton,
  cn,
  EmptyState,
  Menu,
  MenuItem,
  MenuSeparator,
  Switch,
  softSpring,
} from '@asabot/panel-ui'
import {
  ArrowDown,
  ArrowUp,
  Braces,
  Ellipsis,
  FileText,
  GripVertical,
  KeyRound,
  MessagesSquare,
  Pencil,
  Plus,
  Route,
  Trash2,
  Webhook,
} from 'lucide-react'
import { motion } from 'motion/react'
import { useState } from 'react'
import {
  type CenterView,
  collections,
  type Draft,
  draft,
  endpoint,
  fields,
  presets,
  type RoutingConfig,
  type Rule,
  type Section,
  upsert,
} from './model.ts'

const icons = { sources: Webhook, rules: Route, groups: MessagesSquare, templates: FileText }
const notes = {
  sources: '每个来源拥有独立的接收地址，可绑定多个入站凭据。',
  rules: '从上到下匹配。命中后可继续尝试后续规则，同一会话仅投递一次。',
  groups: '在多条规则中共用一组会话，修改后对新通知生效。',
  templates: '使用通知字段生成消息，可按平台覆盖正文。',
}
function describe(rule: Rule, config: RoutingConfig) {
  const labels = [...new Set(rule.conditions.flatMap((g) => g.items.map((c) => fields[c.field])))]
  const scope = labels.length ? labels.join('、') : '所有通知'
  const targets = rule.groups.map((id) => config.groups.find((group) => group.id === id)?.name)
  if (rule.targets.length) targets.push(`${rule.targets.length} 个会话`)
  const action =
    rule.action === 'ignore' ? '忽略' : rule.action === 'script' ? '运行脚本' : targets.join('、')
  return [scope, action, rule.stop ? '停止匹配' : '继续匹配'].join(' · ')
}
function description(row: Draft, view: CenterView) {
  switch (row.section) {
    case 'rules':
      return describe(row.item, view.config)
    case 'sources':
      return endpoint(row.item)
    case 'groups':
      return row.item.targets.join('、')
    case 'templates':
      return row.item.body
  }
}
export function Collection({
  section,
  view,
  edit,
  remove,
  save,
  saving,
  credentials,
}: {
  section: Section
  view: CenterView
  edit: (draft: Draft) => void
  remove: (draft: Draft) => void
  save: (config: RoutingConfig) => void
  saving: boolean
  credentials: () => void
}) {
  const config = view.config
  const rows = config[section]
  const Icon = icons[section]
  const [moving, setMoving] = useState<number>()
  const [over, setOver] = useState<number>()
  const create = () => edit(draft(section, config))
  function move(from: number, to: number) {
    const rules = [...config.rules]
    const [rule] = rules.splice(from, 1)
    if (!rule || from === to) return
    rules.splice(to, 0, rule)
    save({ ...config, rules })
  }
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <p className="mr-auto max-w-xl text-[13px] leading-5 text-fg-2">{notes[section]}</p>
        {section === 'sources' && (
          <Button onClick={credentials}>
            <KeyRound className="size-4" />
            入站凭据
          </Button>
        )}
        <Button variant="primary" onClick={create} disabled={saving}>
          <Plus className="size-4" />
          新建{collections[section]}
        </Button>
      </div>
      <Card className="overflow-hidden">
        {!rows.length ? (
          <EmptyState
            icon={<Icon />}
            title={`还没有${collections[section]}`}
            description={
              {
                sources: '选择通用 JSON、Gotify、GitHub、Grafana 或 Uptime Kuma。',
                groups: '可以直接将通知发往单个会话，或在这里组合多个会话。',
                rules: '添加第一条规则，决定哪些会话会收到通知。',
                templates: '默认将标题和正文组合为纯文本消息。',
              }[section]
            }
          />
        ) : (
          <div className="divide-y divide-border">
            {rows.map((item, i) => {
              const row = draft(section, config, item.id)
              const info = description(row, view)
              return (
                <motion.div
                  layout="position"
                  transition={softSpring}
                  key={item.id}
                  className={cn(
                    'group flex items-center gap-2 px-3 py-4 transition-colors hover:bg-surface-2/40 sm:gap-4 sm:px-5',
                    over === i && 'bg-accent-soft',
                  )}
                  onDragOver={(e) => {
                    if (moving !== undefined) {
                      e.preventDefault()
                      setOver(i)
                    }
                  }}
                  onDrop={(e) => {
                    if (moving !== undefined) {
                      e.preventDefault()
                      move(moving, i)
                      setMoving(undefined)
                      setOver(undefined)
                    }
                  }}
                >
                  {section === 'rules' ? (
                    <button
                      type="button"
                      disabled={saving}
                      aria-label={`调整 ${item.name} 的优先级`}
                      onKeyDown={(event) => {
                        if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return
                        event.preventDefault()
                        const next = i + (event.key === 'ArrowDown' ? 1 : -1)
                        if (next >= 0 && next < rows.length) move(i, next)
                      }}
                      draggable={!saving}
                      onDragStart={(e) => {
                        e.dataTransfer.setData('text/plain', item.id)
                        setMoving(i)
                      }}
                      onDragEnd={() => {
                        setMoving(undefined)
                        setOver(undefined)
                      }}
                      className="flex cursor-grab items-center gap-1 text-xs text-fg-2 tabular"
                      title="拖动或使用上下方向键排序"
                    >
                      <GripVertical className="size-4" />
                      {i + 1}
                    </button>
                  ) : (
                    <div className="hidden size-10 shrink-0 place-items-center rounded-xl border border-border bg-surface-2/60 text-fg-2 sm:grid">
                      <Icon className="size-4.5" />
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => edit(row)}
                      className="block max-w-full cursor-pointer truncate text-[13.5px] font-semibold hover:text-accent-soft-fg"
                    >
                      {item.name}
                    </button>
                    <div className="mt-1 flex min-w-0 items-center gap-1 text-xs text-fg-2">
                      <span className={cn('truncate', section === 'sources' && 'font-mono')} title={info}>
                        {info}
                      </span>
                      {section === 'sources' && (
                        <CopyButton value={info} label={`复制 ${item.name} 接收地址`} />
                      )}
                    </div>
                  </div>
                  <div className="hidden sm:block">
                    {row.section === 'sources' && (
                      <Badge>
                        {presets[row.item.preset]} · {row.item.credentials.length} 凭据
                      </Badge>
                    )}
                    {row.section === 'groups' && <Badge>{row.item.targets.length} 个会话</Badge>}
                    {row.section === 'templates' && (
                      <Badge>{row.item.format === 'text' ? '纯文本' : 'Markdown'}</Badge>
                    )}
                  </div>
                  {'enabled' in item && (
                    <Switch
                      aria-label={`启用 ${item.name}`}
                      checked={item.enabled}
                      disabled={saving}
                      onCheckedChange={(enabled) =>
                        save(upsert(config, { ...row, item: { ...item, enabled } } as Draft))
                      }
                    />
                  )}
                  <Menu
                    trigger={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        disabled={saving}
                        aria-label={`管理 ${item.name}`}
                      >
                        <Ellipsis className="size-4" />
                      </Button>
                    }
                  >
                    <MenuItem icon={<Pencil />} onSelect={() => edit(row)}>
                      编辑
                    </MenuItem>
                    {section === 'rules' && (
                      <>
                        <MenuItem disabled={i === 0} icon={<ArrowUp />} onSelect={() => move(i, i - 1)}>
                          上移
                        </MenuItem>
                        <MenuItem
                          disabled={i === rows.length - 1}
                          icon={<ArrowDown />}
                          onSelect={() => move(i, i + 1)}
                        >
                          下移
                        </MenuItem>
                      </>
                    )}
                    <MenuSeparator />
                    <MenuItem danger icon={<Trash2 />} onSelect={() => remove(row)}>
                      删除
                    </MenuItem>
                  </Menu>
                </motion.div>
              )
            })}
          </div>
        )}
      </Card>
      {section === 'sources' && (
        <>
          <Card>
            <CardHeader
              title="插件来源"
              description="在插件中声明 notifications 服务，调用 publish 提交通知。"
            />
            <div className="flex flex-wrap items-center gap-2 px-5 pb-5">
              {view.publishers.length ? (
                view.publishers.map((name) => <Badge key={name}>{name}</Badge>)
              ) : (
                <span className="inline-flex items-center gap-2 text-[13px] text-fg-2">
                  <Braces className="size-4" />
                  暂无声明此服务的插件
                </span>
              )}
            </div>
          </Card>
          {!!view.legacyTargets.length && (
            <Card>
              <CardHeader
                title="原有 Webhook"
                description="允许从未绑定来源的凭据通过 /notify 和 /gotify 发送到原有通知目标。"
                action={
                  <Switch
                    aria-label="启用原有 Webhook"
                    checked={config.legacy}
                    disabled={saving}
                    onCheckedChange={(legacy) => save({ ...config, legacy })}
                  />
                }
              />
              <p className="break-all px-5 pb-4 font-mono text-xs text-fg-2">
                {view.legacyTargets.join('、')}
              </p>
            </Card>
          )}
        </>
      )}
    </div>
  )
}
