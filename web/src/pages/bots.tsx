import {
  Avatar,
  Badge,
  Button,
  Card,
  CopyButton,
  cn,
  Dialog,
  EmptyState,
  ErrorState,
  Field,
  formatNumber,
  Input,
  PageHeader,
  Segmented,
  Select,
  Skeleton,
  stagger,
  staggerItem,
  Textarea,
  useFadeUp,
} from '@asabot/panel-ui'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Check, ChevronRight, Minus, Plus, Radio, Search, Send, X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { type FormEvent, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { api } from '../lib/api.ts'
import { type CapabilityRow, capabilityRows } from '../lib/capabilities.ts'
import { groupPath } from '../lib/groups.ts'
import { botDisplayName, botPath } from '../lib/management.ts'
import { isValidId } from '../lib/platform.ts'
import { Link, navigate, usePath } from '../lib/router.tsx'
import { useKnownTargets } from '../lib/target-options.ts'
import type { BotCapabilities, BotView, ChannelTarget } from '../lib/types.ts'
import { BotDetailPage } from './bot-detail.tsx'
import { ConnectionsPage, RobotTabs } from './connections.tsx'

export function BotsPage() {
  const path = usePath()
  const fadeUp = useFadeUp()
  const isList = path === '/bots' || path === '/bots/connections'
  const isConnection = path.startsWith('/bots/connections/')
  const pageKey = isList ? '/bots' : isConnection ? path : path.split('/').slice(0, 4).join('/')
  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div key={pageKey} {...fadeUp}>
        {isList ? (
          <BotOverview view={path === '/bots' ? 'bots' : 'connections'} />
        ) : isConnection ? (
          <ConnectionsPage path={path} />
        ) : (
          <BotDetailPage path={path} />
        )}
      </motion.div>
    </AnimatePresence>
  )
}

function BotOverview({ view }: { view: 'bots' | 'connections' }) {
  const fadeUp = useFadeUp()
  return (
    <>
      <PageHeader
        title="机器人"
        description="管理机器人账号与平台连接"
        actions={
          <Button variant="primary" onClick={() => navigate('/bots/connections/new')}>
            <Plus className="size-4" />
            添加连接
          </Button>
        }
      />
      <RobotTabs view={view} />
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={view} {...fadeUp}>
          {view === 'bots' ? <BotList /> : <ConnectionsPage path="/bots/connections" />}
        </motion.div>
      </AnimatePresence>
    </>
  )
}

function BotList() {
  const bots = useQuery({ queryKey: ['bots'], queryFn: api.bots })
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<'all' | 'online' | 'offline'>('all')

  const filtered = useMemo(() => {
    const list = bots.data ?? []
    const keyword = query.trim().toLowerCase()
    return list.filter((bot) => {
      if (status === 'online' && bot.status !== 'online') return false
      if (status === 'offline' && bot.status === 'online') return false
      if (!keyword) return true
      return (
        botDisplayName(bot).toLowerCase().includes(keyword) ||
        bot.selfId.toLowerCase().includes(keyword) ||
        bot.platform.toLowerCase().includes(keyword)
      )
    })
  }, [bots.data, query, status])

  if (bots.error) return <ErrorState error={bots.error} onRetry={() => void bots.refetch()} />
  if (!bots.data) return <Skeleton className="h-48 rounded-xl" />
  if (!bots.data.length) {
    return (
      <Card>
        <EmptyState
          icon={<Radio />}
          title="还没有机器人"
          description="添加平台连接后，成功登录的机器人会显示在这里。连接失败时可以在“连接”中查看原因。"
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button variant="primary" onClick={() => navigate('/bots/connections/new')}>
                <Plus className="size-4" />
                新建连接
              </Button>
              <Button variant="secondary" onClick={() => navigate('/adapters')}>
                查看适配器
              </Button>
            </div>
          }
        />
      </Card>
    )
  }

  const hasFilter = query.trim().length > 0 || status !== 'all'

  return (
    <div className="space-y-3">
      {bots.data.length > 1 && (
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
            <Input
              aria-label="搜索机器人"
              icon={<Search />}
              placeholder="搜索名称、ID 或平台"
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
            value={status}
            onChange={setStatus}
            options={[
              { value: 'all', label: '全部' },
              { value: 'online', label: '在线' },
              { value: 'offline', label: '离线' },
            ]}
          />
          <span className="ml-auto text-[12px] text-fg-3 tabular">
            {filtered.length} / {bots.data.length}
          </span>
        </div>
      )}
      {filtered.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Radio />}
            title="没有匹配的机器人"
            action={
              hasFilter ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setQuery('')
                    setStatus('all')
                  }}
                >
                  清空筛选
                </Button>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {filtered.map((bot) => (
            <Link to={botPath(bot)} key={`${bot.platform}:${bot.selfId}`} className="block">
              <Card className="flex items-center gap-4 p-5 transition-colors hover:border-border-strong">
                <Avatar id={bot.selfId} name={botDisplayName(bot)} src={bot.avatar} size={48} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-[15px] font-semibold">{botDisplayName(bot)}</span>
                    <Badge
                      tone={
                        bot.status === 'online'
                          ? 'success'
                          : bot.status === 'connecting'
                            ? 'warning'
                            : 'neutral'
                      }
                      dot
                    >
                      {bot.status === 'online' ? '在线' : bot.status === 'connecting' ? '连接中' : '离线'}
                    </Badge>
                  </div>
                  <p className="mt-1 text-[12px] text-fg-3">{bot.platform}</p>
                  <p className="mt-0.5 truncate font-mono text-[12px] text-fg-3">{bot.selfId}</p>
                </div>
                <ChevronRight className="size-4 shrink-0 text-fg-3" />
              </Card>
            </Link>
          ))}
        </div>
      )}
    </div>
  )
}

export function CapabilityPanel({
  capabilities,
  adapter = false,
}: {
  capabilities: BotCapabilities
  adapter?: boolean
}) {
  const { segments, styles, actions } = capabilityRows(capabilities)
  return (
    <div className="space-y-4 border-t border-border bg-surface-2/40 px-5 py-4">
      <p className="text-[12.5px] leading-relaxed text-fg-3">
        {adapter ? '适配器声明的实现范围，具体机器人能力以机器人详情为准。' : '机器人上报的消息与操作能力。'}
        平台应用授权需在平台侧配置。
      </p>
      <CapabilityGroup title="消息内容" rows={segments} />
      <CapabilityGroup title="文本样式" rows={styles} />
      <CapabilityGroup title="操作" rows={actions} />
    </div>
  )
}

function CapabilityGroup({ title, rows }: { title: string; rows: CapabilityRow[] }) {
  return (
    <div>
      <div className="mb-2 text-[12px] font-medium text-fg-2">{title}</div>
      <ul className="flex flex-wrap gap-1.5">
        {rows.map((row) => (
          <li
            key={row.key}
            title={row.key}
            className={cn(
              'flex items-center gap-1 rounded-md border px-2 py-0.5 text-[12px]',
              row.supported
                ? 'border-border bg-surface text-fg'
                : 'border-dashed border-border text-fg-3 line-through decoration-fg-3/50',
            )}
          >
            {row.supported ? (
              <Check className="size-3 text-success" />
            ) : (
              <Minus className="size-3 text-fg-3" />
            )}
            {row.label}
          </li>
        ))}
      </ul>
    </div>
  )
}

export function GroupList({ bot, onSend }: { bot: BotView; onSend: (groupId: string) => void }) {
  const groups = useQuery({
    queryKey: ['bot-groups', bot.platform, bot.selfId],
    queryFn: () => api.botGroups(bot),
  })
  const [query, setQuery] = useState('')
  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    return (groups.data ?? []).filter(
      (group) =>
        !keyword || group.groupName.toLowerCase().includes(keyword) || group.groupId.includes(keyword),
    )
  }, [groups.data, query])

  return (
    <div className="border-t border-border bg-surface-2/40 px-5 py-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <span className="text-[12.5px] text-fg-3">
          {groups.data ? `共 ${groups.data.length} 个群` : '加载中…'}
        </span>
        <Input
          icon={<Search />}
          placeholder="搜索群名或群号"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="w-56"
        />
      </div>
      {groups.isPending ? (
        <div className="grid gap-2 sm:grid-cols-2">
          <Skeleton className="h-14" />
          <Skeleton className="h-14" />
        </div>
      ) : groups.error ? (
        <p className="text-[13px] text-danger">{groups.error.message}</p>
      ) : (
        <motion.ul
          variants={stagger}
          initial="initial"
          animate="animate"
          className="grid max-h-80 gap-2 overflow-y-auto sm:grid-cols-2"
        >
          {filtered.map((group) => (
            <motion.li
              key={group.groupId}
              variants={staggerItem}
              className="group flex items-center gap-3 rounded-xl border border-border bg-surface px-3 py-2.5"
            >
              <span className="flex size-8 items-center justify-center rounded-lg bg-surface-2 text-[12px] font-medium text-fg-2">
                {group.groupName.slice(0, 1)}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium">{group.groupName}</div>
                <div className="font-mono text-[11.5px] text-fg-3">
                  {group.groupId}
                  {group.memberCount !== undefined && ` · ${formatNumber(group.memberCount)} 人`}
                </div>
              </div>
              <Link
                className="text-[12px] text-accent"
                to={groupPath(`${bot.platform}:${bot.selfId}:group:${group.groupId}`)}
              >
                群设置
              </Link>
              <CopyButton
                value={`${bot.platform}:${bot.selfId}:group:${group.groupId}`}
                label={`复制 ${group.groupName} 的会话目标`}
                className="shrink-0"
              />
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`向 ${group.groupName} 发送消息`}
                className="shrink-0"
                onClick={() => onSend(group.groupId)}
              >
                <Send className="size-3.5" />
              </Button>
            </motion.li>
          ))}
        </motion.ul>
      )}
    </div>
  )
}

export function SendDialog({
  state,
  onClose,
}: {
  state: { bot: BotView; target?: ChannelTarget } | null
  onClose: () => void
}) {
  const [type, setType] = useState<ChannelTarget['type']>('group')
  const [id, setId] = useState('')
  const [text, setText] = useState('')
  const [lastState, setLastState] = useState(state)
  const [recentPick, setRecentPick] = useState<string | undefined>(undefined)
  const known = useKnownTargets(state !== null)
  const recentOptions = useMemo(() => {
    const seen = new Set<string>()
    return known.targets
      .filter(
        (target) =>
          target.platform === state?.bot.platform &&
          target.selfId === state?.bot.selfId &&
          !target.value.includes('-thread:'),
      )
      .filter((target) => {
        const key = `${target.type}:${target.id}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .map((target) => ({ value: `${target.type}:${target.id}`, label: target.label }))
  }, [known.targets, state?.bot.platform, state?.bot.selfId])
  if (state !== lastState) {
    // Prefill when the dialog opens for a specific target.
    setLastState(state)
    setRecentPick(undefined)
    if (state?.target) {
      setType(state.target.type)
      setId(state.target.id)
    }
  }
  const send = useMutation({
    mutationFn: api.send,
    onSuccess: () => {
      toast.success('已发送')
      setText('')
      onClose()
    },
  })
  const valid = isValidId(id) && text.trim().length > 0
  const submit = (event?: FormEvent) => {
    event?.preventDefault()
    if (!state || !valid) return
    send.mutate({
      target: { platform: state.bot.platform, selfId: state.bot.selfId, type, id: id.trim() },
      message: text,
    })
  }
  return (
    <Dialog
      open={state !== null}
      onOpenChange={(open) => !open && onClose()}
      title="发送消息"
      description={state ? `以 ${botDisplayName(state.bot)} 的身份发送` : undefined}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" loading={send.isPending} disabled={!valid} onClick={() => submit()}>
            <Send className="size-3.5" />
            发送
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4">
        <Segmented
          value={type}
          onChange={(next) => {
            setType(next)
            setRecentPick(undefined)
          }}
          options={[
            { value: 'group', label: '群聊' },
            { value: 'private', label: '私聊' },
          ]}
        />
        {recentOptions.length > 0 && (
          <Field label="最近会话" htmlFor="send-recent" hint="选择后自动填入类型和 ID，也可以继续手动修改">
            <Select
              id="send-recent"
              className="w-full"
              value={recentPick}
              placeholder="从最近会话选择"
              options={recentOptions}
              onValueChange={(value) => {
                const [nextType, ...rest] = value.split(':')
                if (nextType !== 'group' && nextType !== 'private') return
                setRecentPick(value)
                setType(nextType)
                setId(rest.join(':'))
              }}
            />
          </Field>
        )}
        <Field label={type === 'group' ? '群 ID' : '用户 ID'} htmlFor="send-id">
          <Input
            id="send-id"
            value={id}
            onChange={(event) => {
              setId(event.target.value)
              setRecentPick(undefined)
            }}
            className="font-mono"
          />
        </Field>
        <Field label="内容" htmlFor="send-text" hint="按纯文本发送">
          <Textarea
            id="send-text"
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) submit()
            }}
          />
        </Field>
      </form>
    </Dialog>
  )
}
