import {
  Button,
  Dialog,
  ErrorState,
  PageHeader,
  PageTabs,
  Sheet,
  Skeleton,
  softSpring,
} from '@asabot/panel-ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FlaskConical, History } from 'lucide-react'
import { motion } from 'motion/react'
import { useState } from 'react'
import { PluginCredentialsTab } from '../../components/plugin-credentials.tsx'
import { api } from '../../lib/api.ts'
import { timeText } from '../../lib/management.ts'
import { navigate, usePath } from '../../lib/router.tsx'
import { Collection } from './collection.tsx'
import { Editor } from './editor.tsx'
import {
  type CenterView,
  choices,
  configKey,
  type Draft,
  draft,
  getCenter,
  owner,
  type RoutingConfig,
  type RoutingSnapshot,
  type Tab,
  tabs,
} from './model.ts'
import { Overview } from './overview.tsx'
import { Simulator } from './preview.tsx'
import { Detail, Records } from './records.tsx'

type Overlay =
  | { kind: 'test' | 'credentials' | 'versions' }
  | { kind: 'details'; id: string }
  | { kind: 'edit' | 'remove'; entry: Draft; view: CenterView }
function Versions({
  view,
  close,
  restore,
  pending,
}: {
  view: CenterView
  close: () => void
  restore: (config: RoutingConfig) => void
  pending: boolean
}) {
  const [selected, setSelected] = useState<number>()
  const query = useQuery({
    queryKey: ['notifications', 'version', selected],
    queryFn: () => api.ext<RoutingSnapshot>(owner, 'GET', `/versions/${selected}`),
    enabled: !!selected,
  })
  return (
    <Sheet
      open
      title="配置历史"
      subtitle="保留最近 30 次保存。恢复会创建新版本，凭据与投递记录独立管理。"
      onOpenChange={close}
    >
      <div className="divide-y divide-border px-5">
        {view.versions.map((v) => (
          <div key={v.revision} className="flex items-center justify-between gap-3 py-4 text-[13px]">
            <span>
              版本 {v.revision} · {timeText(v.time)}
            </span>
            {v.revision === view.revision ? (
              <span className="text-accent-soft-fg">当前使用</span>
            ) : (
              <Button size="sm" onClick={() => setSelected(v.revision)}>
                查看
              </Button>
            )}
          </div>
        ))}
      </div>
      <Dialog
        open={selected !== undefined}
        title={`版本 ${selected}`}
        onOpenChange={() => setSelected(undefined)}
        description="恢复会替换所有来源、规则、目标组及模板，已修改脚本的状态将重置。"
        className="max-w-xl"
        footer={
          <>
            <Button onClick={() => setSelected(undefined)}>取消</Button>
            <Button
              loading={pending}
              disabled={!query.data}
              variant="primary"
              onClick={() => query.data && restore(query.data.config)}
            >
              恢复此版本
            </Button>
          </>
        }
      >
        {query.error ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        ) : !query.data ? (
          <Skeleton className="h-40" />
        ) : (
          <pre className="max-h-[50vh] overflow-auto rounded-lg bg-surface-2 p-3 text-xs whitespace-pre-wrap wrap-anywhere">
            {JSON.stringify(query.data.config, null, 2)}
          </pre>
        )}
      </Dialog>
    </Sheet>
  )
}
const shortLabels: Record<Tab, string> = {
  overview: '概览',
  sources: '来源',
  rules: '路由',
  groups: '目标组',
  templates: '模板',
  records: '记录',
}
const navigation = choices(tabs).map(({ value, label }) => ({
  value,
  label: (
    <>
      <span className="hidden sm:inline">{label}</span>
      <span className="sm:hidden">{shortLabels[value]}</span>
    </>
  ),
}))
export default function NotificationsPage() {
  const client = useQueryClient()
  const path = usePath().split('/')[2] ?? ''
  const tab = choices(tabs).find((t) => t.value === path)?.value ?? 'overview'
  const [overlay, setOverlay] = useState<Overlay>()
  const query = useQuery({ queryKey: configKey, queryFn: getCenter, refetchOnWindowFocus: true })
  const save = useMutation({
    mutationFn: (body: RoutingSnapshot) => api.ext<CenterView>(owner, 'PUT', '/config', body),
    meta: { silent: overlay?.kind === 'edit' },
    onSuccess: (next) => {
      client.setQueryData(configKey, next)
      if (overlay?.kind === 'edit') open(overlay.entry.section)
      setOverlay(undefined)
    },
  })
  const close = () => {
    if (!save.isPending) {
      save.reset()
      setOverlay(undefined)
    }
  }
  const open = (next: Tab) => navigate(next === 'overview' ? '/notifications' : `/notifications/${next}`)
  if (query.error) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />
  const view = query.data
  if (!view) return <Skeleton className="h-80 rounded-xl" />
  const change = (config: RoutingConfig) => save.mutate({ config, revision: view.revision })
  const inspect = (id: string) => setOverlay({ kind: 'details', id })
  const edit = (entry: Draft) => {
    save.reset()
    setOverlay({ kind: 'edit', entry, view })
  }
  const simulate = () => setOverlay({ kind: 'test' })
  return (
    <>
      <PageHeader
        title="通知中心"
        actions={
          <>
            {!!view.versions.length && (
              <Button variant="ghost" onClick={() => setOverlay({ kind: 'versions' })}>
                <History className="size-4" />
                配置历史
              </Button>
            )}
            <Button
              variant={tab === 'overview' && view.config.rules.length ? 'primary' : 'secondary'}
              onClick={simulate}
            >
              <FlaskConical className="size-4" />
              测试路由
            </Button>
          </>
        }
      />
      <PageTabs
        value={tab}
        tabs={navigation}
        onChange={open}
        className="mb-5 justify-between gap-x-2 sm:justify-start sm:gap-x-5"
      />
      <motion.div
        key={tab}
        initial={{ opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        transition={softSpring}
      >
        {tab === 'overview' ? (
          <Overview
            view={view}
            open={open}
            create={(section) => edit(draft(section, view.config))}
            inspect={inspect}
          />
        ) : tab === 'records' ? (
          <Records inspect={inspect} />
        ) : (
          <Collection
            view={view}
            section={tab}
            save={change}
            saving={save.isPending}
            edit={edit}
            remove={(entry) => setOverlay({ kind: 'remove', entry, view })}
            credentials={() => setOverlay({ kind: 'credentials' })}
          />
        )}
      </motion.div>
      {overlay?.kind === 'edit' && (
        <Editor
          initial={overlay.entry}
          view={overlay.view}
          save={(config) => save.mutate({ config, revision: overlay.view.revision })}
          saving={save.isPending}
          error={save.error}
          close={close}
        />
      )}
      {overlay?.kind === 'credentials' && (
        <Sheet open title="入站凭据" onOpenChange={close}>
          <div className="p-5">
            <PluginCredentialsTab name={owner} />
          </div>
        </Sheet>
      )}
      {overlay?.kind === 'test' && <Simulator view={view} inspect={inspect} close={close} />}
      {overlay?.kind === 'details' && <Detail id={overlay.id} close={close} />}
      {overlay?.kind === 'versions' && (
        <Versions view={view} close={close} pending={save.isPending} restore={change} />
      )}
      {overlay?.kind === 'remove' && (
        <Dialog
          open
          title={`删除「${overlay.entry.item.name}」？`}
          description="更改将用于之后收到的通知，已安排的投递仍按原计划执行。"
          onOpenChange={close}
          footer={
            <>
              <Button onClick={close}>取消</Button>
              <Button
                variant="danger"
                loading={save.isPending}
                onClick={() => {
                  const {
                    entry: { section, item },
                    view: { config, revision },
                  } = overlay
                  save.mutate({
                    revision,
                    config: { ...config, [section]: config[section].filter((row) => row.id !== item.id) },
                  })
                }}
              >
                删除
              </Button>
            </>
          }
        />
      )}
    </>
  )
}
