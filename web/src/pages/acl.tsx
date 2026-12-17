import {
  Button,
  Card,
  CardHeader,
  CopyButton,
  Dialog,
  EmptyState,
  ErrorState,
  Field,
  Input,
  PageHeader,
  Segmented,
  Skeleton,
  softSpring,
} from '@asabot/panel-ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Ban, CheckCircle2, Plus, Search, ShieldCheck, Trash2, User, Users, X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { type FormEvent, useState } from 'react'
import { toast } from 'sonner'
import { api } from '../lib/api.ts'
import { isValidId, usePlatforms } from '../lib/platform.ts'
import type { AccessEntry, AccessList, AccessSubject } from '../lib/types.ts'

const sameEntry = (a: AccessEntry, b: AccessEntry) =>
  a.list === b.list && a.subject === b.subject && a.key === b.key

export function AclPage() {
  const client = useQueryClient()
  const acl = useQuery({ queryKey: ['acl'], queryFn: api.acl })
  const [dialog, setDialog] = useState<AccessList | null>(null)
  const [query, setQuery] = useState('')
  const [subjectFilter, setSubjectFilter] = useState<'all' | AccessSubject>('all')

  const add = useMutation({
    mutationFn: api.addAcl,
    onSuccess: (_result, entry) => {
      client.setQueryData<AccessEntry[]>(['acl'], (list = []) => [
        ...list.filter((item) => !sameEntry(item, entry)),
        entry,
      ])
      setDialog(null)
      toast.success('已添加')
    },
  })
  const remove = useMutation({
    mutationFn: api.removeAcl,
    onSuccess: (_result, entry) => {
      client.setQueryData<AccessEntry[]>(['acl'], (list = []) =>
        list.filter((item) => !sameEntry(item, entry)),
      )
      toast('已移除', {
        description: entry.key,
        action: { label: '撤销', onClick: () => add.mutate(entry) },
      })
    },
  })

  const lists: { list: AccessList; title: string; description: string; icon: typeof Ban }[] = [
    { list: 'block', title: '屏蔽名单', description: '名单中的用户或群发来的事件一律忽略', icon: Ban },
    {
      list: 'allow',
      title: '白名单',
      description: '非空时，只有名单中的用户（或群）能使用机器人',
      icon: CheckCircle2,
    },
  ]

  return (
    <>
      <PageHeader
        title="访问控制"
        description="超管始终不受限制。用户和群两个维度分别生效：某一维度的白名单为空时，不限制这个维度。"
      />
      <div className="mb-3 flex flex-wrap items-center gap-2.5">
        <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
          <Input
            aria-label="搜索访问控制规则"
            icon={<Search />}
            placeholder="搜索用户 ID、群 ID 或平台"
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
          value={subjectFilter}
          onChange={setSubjectFilter}
          options={[
            { value: 'all', label: '全部' },
            { value: 'user', label: '用户' },
            { value: 'group', label: '群' },
          ]}
        />
      </div>
      <div className="grid gap-3 lg:grid-cols-2">
        {lists.map(({ list, title, description, icon: Icon }) => {
          const allEntries = acl.data?.filter((entry) => entry.list === list) ?? []
          const keyword = query.trim().toLowerCase()
          const entries = allEntries.filter(
            (entry) =>
              (subjectFilter === 'all' || entry.subject === subjectFilter) &&
              (!keyword || entry.key.toLowerCase().includes(keyword)),
          )
          const filteredOut = allEntries.length > 0 && entries.length === 0
          return (
            <Card key={list} className="flex flex-col">
              <CardHeader
                title={
                  <span className="flex items-center gap-2">
                    <Icon className={list === 'block' ? 'size-4 text-danger' : 'size-4 text-success'} />
                    {title}
                  </span>
                }
                description={description}
                action={
                  <Button size="sm" onClick={() => setDialog(list)}>
                    <Plus className="size-3.5" />
                    添加
                  </Button>
                }
              />
              <div className="flex-1 px-2 pb-2">
                {acl.error && !acl.data ? (
                  <ErrorState
                    error={acl.error}
                    onRetry={() => void acl.refetch()}
                    retrying={acl.isFetching}
                    className="py-8"
                  />
                ) : acl.isPending ? (
                  <div className="space-y-2 px-3 pb-2">
                    <Skeleton className="h-11" />
                    <Skeleton className="h-11" />
                  </div>
                ) : entries.length === 0 ? (
                  <EmptyState
                    icon={<ShieldCheck />}
                    title={filteredOut ? '没有匹配的条目' : '名单为空'}
                    className="py-10"
                  />
                ) : (
                  <ul>
                    <AnimatePresence initial={false}>
                      {entries.map((entry) => {
                        const [platform, ...rest] = entry.key.split(':')
                        return (
                          <motion.li
                            key={`${entry.subject}:${entry.key}`}
                            layout
                            initial={{ opacity: 0, x: -8 }}
                            animate={{ opacity: 1, x: 0 }}
                            exit={{ opacity: 0, x: 8, transition: { duration: 0.15 } }}
                            transition={softSpring}
                            className="group flex items-center gap-3 rounded-xl px-3 py-2.5 hover:bg-surface-2/70"
                          >
                            <span className="flex size-8 items-center justify-center rounded-lg bg-surface-2 text-fg-3">
                              {entry.subject === 'user' ? (
                                <User className="size-4" />
                              ) : (
                                <Users className="size-4" />
                              )}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="font-mono text-[13px] text-fg">{rest.join(':')}</div>
                              <div className="text-[11.5px] text-fg-3">
                                {entry.subject === 'user' ? '用户' : '群'} · {platform}
                              </div>
                            </div>
                            <CopyButton
                              value={entry.key}
                              label="复制 ID"
                              className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                            />
                            <Button
                              variant="danger-ghost"
                              size="icon-sm"
                              aria-label="移除"
                              className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                              onClick={() => remove.mutate(entry)}
                            >
                              <Trash2 className="size-3.5" />
                            </Button>
                          </motion.li>
                        )
                      })}
                    </AnimatePresence>
                  </ul>
                )}
              </div>
            </Card>
          )
        })}
      </div>
      <AddEntryDialog
        list={dialog}
        pending={add.isPending}
        onClose={() => setDialog(null)}
        onSubmit={(entry) => add.mutate(entry)}
      />
    </>
  )
}

function AddEntryDialog({
  list,
  pending,
  onClose,
  onSubmit,
}: {
  list: AccessList | null
  pending: boolean
  onClose: () => void
  onSubmit: (entry: AccessEntry) => void
}) {
  const [subject, setSubject] = useState<AccessSubject>('user')
  const [id, setId] = useState('')
  const platforms = usePlatforms()
  const [platform, setPlatform] = useState('')
  const effectivePlatform = platform || platforms[0] || ''
  const valid = isValidId(id) && effectivePlatform.trim().length > 0

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!list || !valid) return
    onSubmit({ list, subject, key: `${effectivePlatform.trim()}:${id.trim()}` })
    setId('')
  }

  return (
    <Dialog
      open={list !== null}
      onOpenChange={(open) => !open && onClose()}
      title={list === 'block' ? '添加到屏蔽名单' : '添加到白名单'}
      description={
        list === 'allow' ? '注意：白名单非空后，不在名单里的用户（或群）将无法使用机器人。' : undefined
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            variant={list === 'block' ? 'danger' : 'primary'}
            loading={pending}
            disabled={!valid}
            onClick={submit}
          >
            添加
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4">
        <Segmented
          value={subject}
          onChange={setSubject}
          options={[
            { value: 'user', label: '用户' },
            { value: 'group', label: '群' },
          ]}
        />
        <div className="grid grid-cols-[1fr_120px] gap-3">
          <Field label={subject === 'user' ? '用户 ID' : '群 ID'} htmlFor="acl-id">
            <Input
              id="acl-id"
              autoFocus
              value={id}
              onChange={(event) => setId(event.target.value)}
              className="font-mono"
            />
          </Field>
          <Field label="平台" htmlFor="acl-platform">
            <Input
              id="acl-platform"
              value={effectivePlatform}
              placeholder="平台"
              onChange={(event) => setPlatform(event.target.value)}
              className="font-mono"
            />
          </Field>
        </div>
      </form>
    </Dialog>
  )
}
