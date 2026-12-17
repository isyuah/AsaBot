import {
  Badge,
  Button,
  Card,
  CompatibilityInfo,
  cn,
  EmptyState,
  Input,
  Segmented,
  Switch,
} from '@asabot/panel-ui'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, Puzzle, Search, Settings2, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { api } from '../lib/api.ts'
import { botDisplayName, invalidatePolicies, pluginPath } from '../lib/management.ts'
import { Link } from '../lib/router.tsx'
import type { BotPluginView, BotView } from '../lib/types.ts'
import { ScopedConfig } from './scoped-config.tsx'

type PluginFilter = 'all' | 'active' | 'inactive' | 'overridden'

function hasBotOverride(plugin: BotPluginView): boolean {
  return (
    plugin.overrideEnabled !== undefined ||
    (plugin.override !== undefined && Object.keys(plugin.override).length > 0)
  )
}

export function BotPlugins({
  bot,
  plugins,
  initialOpen,
}: {
  bot: BotView
  plugins: BotPluginView[]
  initialOpen?: string
}) {
  const [open, setOpen] = useState<string | null>(initialOpen ?? null)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<PluginFilter>('all')

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    return plugins.filter((plugin) => {
      const effectiveActive = plugin.state === 'active' && plugin.botEnabled
      if (filter === 'active' && !effectiveActive) return false
      if (filter === 'inactive' && effectiveActive) return false
      if (filter === 'overridden' && !hasBotOverride(plugin)) return false
      if (!keyword) return true
      return (
        plugin.name.toLowerCase().includes(keyword) ||
        (plugin.description?.toLowerCase().includes(keyword) ?? false)
      )
    })
  }, [plugins, query, filter])

  const hasFilter = query.trim().length > 0 || filter !== 'all'

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
          <Input
            aria-label="搜索机器人插件"
            icon={<Search />}
            placeholder="搜索插件名称或说明"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className={query ? 'pr-8' : undefined}
          />
          {query && (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => setQuery('')}
              className="absolute top-1/2 right-2.5 -translate-y-1/2 cursor-pointer text-fg-3 hover:text-fg"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
        <Segmented
          size="sm"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: '全部' },
            { value: 'active', label: '生效中' },
            { value: 'inactive', label: '未生效' },
            { value: 'overridden', label: '已覆盖' },
          ]}
        />
        <span className="ml-auto text-[12px] text-fg-3 tabular">
          {filtered.length} / {plugins.length}
        </span>
      </div>

      {filtered.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Puzzle />}
            title={hasFilter ? '没有匹配的插件' : '暂无可用插件'}
            description={hasFilter ? '尝试更换搜索词或切换状态筛选。' : undefined}
            action={
              hasFilter ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setQuery('')
                    setFilter('all')
                  }}
                >
                  清空筛选
                </Button>
              ) : undefined
            }
          />
        </Card>
      ) : (
        filtered.map((plugin) => (
          <BotPlugin
            key={plugin.name}
            bot={bot}
            plugin={plugin}
            open={open === plugin.name}
            onOpen={() => setOpen(open === plugin.name ? null : plugin.name)}
          />
        ))
      )}
    </div>
  )
}

function BotPlugin({
  bot,
  plugin,
  open,
  onOpen,
}: {
  bot: BotView
  plugin: BotPluginView
  open: boolean
  onOpen: () => void
}) {
  const client = useQueryClient()
  const toggle = useMutation({
    mutationFn: (enabled: boolean | null) => api.botPlugin(bot, plugin.name, { enabled }),
    onSuccess: () => invalidatePolicies(client),
  })
  const globallyUnavailable = plugin.state === 'disabled' || plugin.state === 'failed'
  return (
    <Card className={cn('overflow-hidden transition-opacity', globallyUnavailable && 'opacity-75')}>
      <div className="flex flex-wrap items-center gap-3 p-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Link to={pluginPath(plugin.name)} className="text-[14px] font-semibold hover:text-accent">
              {plugin.name}
            </Link>
            <Badge
              tone={
                plugin.state === 'active' && plugin.botEnabled
                  ? 'success'
                  : plugin.state === 'failed'
                    ? 'danger'
                    : 'neutral'
              }
            >
              {plugin.state === 'active' && plugin.botEnabled
                ? '生效中'
                : plugin.state === 'disabled'
                  ? '全局已停用'
                  : plugin.state === 'failed'
                    ? '全局加载失败'
                    : plugin.state === 'loading'
                      ? '全局加载中'
                      : '本机器人停用'}
            </Badge>
          </div>
          {plugin.description && <p className="mt-1 text-[12.5px] text-fg-3">{plugin.description}</p>}
          <div className="mt-2">
            <CompatibilityInfo value={plugin.compatibility} />
          </div>
        </div>
        <div className="flex items-center gap-3">
          {plugin.configSchema && (
            <Button variant="ghost" size="sm" aria-expanded={open} onClick={onOpen}>
              <Settings2 className="size-3.5" />
              配置
              <ChevronDown
                className={cn('size-3.5 transition-transform duration-150', open && 'rotate-180')}
              />
            </Button>
          )}
          <Switch
            aria-label={`在 ${botDisplayName(bot)} 上启用 ${plugin.name}`}
            checked={plugin.overrideEnabled ?? plugin.botDefaultEnabled}
            disabled={toggle.isPending}
            onCheckedChange={(enabled) => toggle.mutate(enabled)}
          />
        </div>
      </div>
      {plugin.overrideEnabled !== undefined && (
        <div className="flex items-center justify-between border-t border-border px-4 py-2 text-[12px] text-fg-3">
          <span>机器人开关已单独设置</span>
          <Button variant="ghost" size="sm" loading={toggle.isPending} onClick={() => toggle.mutate(null)}>
            恢复初始设置
          </Button>
        </div>
      )}
      {open && (
        <div className="border-t border-border p-5">
          <ScopedConfig
            plugin={plugin}
            inherited={plugin.config}
            effective={plugin.effectiveConfig}
            override={plugin.override}
            sources={plugin.configSources}
            save={(config) => api.botPlugin(bot, plugin.name, { config })}
            onSaved={() => invalidatePolicies(client)}
          />
        </div>
      )}
    </Card>
  )
}
