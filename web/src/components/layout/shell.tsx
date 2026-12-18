import { Button, cn, Kbd, Logo, Skeleton, StatusDot, softSpring, spring, Tooltip } from '@asabot/panel-ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { LogOut, Menu as MenuIcon, Monitor, Moon, RefreshCw, Search, Sun, WifiOff } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { type ComponentType, lazy, type ReactNode, Suspense, useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api.ts'
import { useConnection } from '../../lib/realtime.tsx'
import { Link, usePath } from '../../lib/router.tsx'
import { resetSession } from '../../lib/session.ts'
import { type ThemePreference, useTheme } from '../../lib/theme.tsx'
import { commandPalette, openCommandPalette } from '../../lib/ui-state.ts'
import { AclPage } from '../../pages/acl.tsx'
import { AdaptersPage } from '../../pages/adapters.tsx'
import { BotsPage } from '../../pages/bots.tsx'
import { CommandsPage } from '../../pages/commands.tsx'
import { GroupsPage } from '../../pages/groups.tsx'
import { HistoryPage } from '../../pages/history.tsx'
import { LogsPage } from '../../pages/logs.tsx'
import { NotFoundPage } from '../../pages/not-found.tsx'
import { OverviewPage } from '../../pages/overview.tsx'
import { PlaygroundPage } from '../../pages/playground.tsx'
import { PluginPageHost } from '../../pages/plugin-page.tsx'
import { PluginDetailPage, PluginsPage } from '../../pages/plugins.tsx'
import { SettingsPage } from '../../pages/settings.tsx'
import { TasksPage } from '../../pages/tasks.tsx'
import { CommandPalette } from '../command-palette.tsx'
import { OperationsDock } from '../plugin-manage.tsx'
import { builtinPluginPages, type NavItem, navGroups, pluginPageItems } from './nav.ts'

const NotificationsPage = lazy(() => import('../../pages/notifications/index.tsx'))

function NotificationsRoute() {
  return (
    <Suspense fallback={<Skeleton className="h-80 rounded-xl" />}>
      <NotificationsPage />
    </Suspense>
  )
}

const pages: Record<string, ComponentType> = {
  '/': OverviewPage,
  '/plugins': PluginsPage,
  '/commands': CommandsPage,
  '/groups': GroupsPage,
  '/history': HistoryPage,
  '/notifications': NotificationsRoute,
  '/bots': BotsPage,
  '/adapters': AdaptersPage,
  '/playground': PlaygroundPage,
  '/logs': LogsPage,
  '/acl': AclPage,
  '/settings': SettingsPage,
  '/tasks': TasksPage,
}

type Route = { key: string; Page: ComponentType } | { key: string; pluginPage: true }

/** The page for a path; `key` drives the page transition, so in-page sub-routes (a group's sheet) don't re-animate. */
function resolveRoute(path: string): Route {
  const page = pages[path]
  if (page) return { key: path, Page: page }
  if (path.startsWith('/bots/')) return { key: '/bots', Page: BotsPage }
  if (path.startsWith('/adapters/')) return { key: '/adapters', Page: AdaptersPage }
  if (path.startsWith('/plugin/')) return { key: '/plugins', Page: PluginDetailPage }
  if (path.startsWith('/groups/')) return { key: '/groups', Page: GroupsPage }
  if (path.startsWith('/tasks/')) return { key: '/tasks', Page: TasksPage }
  if (path.startsWith('/notifications/')) return { key: '/notifications', Page: NotificationsRoute }
  if (path.startsWith('/pages/')) return { key: path, pluginPage: true }
  return { key: path, Page: NotFoundPage }
}

/** Static navigation plus entries that depend on which plugins are active. */
function useNavGroups(): { label: string; items: NavItem[] }[] {
  const plugins = useQuery({ queryKey: ['plugins'], queryFn: api.plugins })
  const active = new Set(
    (plugins.data ?? []).filter((plugin) => plugin.state === 'active').map((p) => p.name),
  )
  const pages = pluginPageItems(plugins.data ?? [])
  return [
    ...navGroups.map((group) => ({
      ...group,
      items: [
        ...group.items,
        ...builtinPluginPages.filter((item) => item.group === group.label && active.has(item.plugin)),
      ],
    })),
    ...(pages.length > 0 ? [{ label: '插件页面', items: pages }] : []),
  ]
}

export function Shell() {
  const path = usePath()
  const reducedMotion = useReducedMotion()
  const [mobileOpen, setMobileOpen] = useState(false)
  const groups = useNavGroups()
  const route = resolveRoute(path)
  const { key } = route
  const pluginPage = 'pluginPage' in route
  const current = groups.flatMap((group) => group.items).find((item) => item.to === key)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        (!event.metaKey && !event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing ||
        event.key.toLowerCase() !== 'k'
      )
        return
      event.preventDefault()
      if (event.repeat) return
      if (commandPalette.get()) commandPalette.set(null)
      else openCommandPalette()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    document.title = current ? `${current.label} · AsaBot` : 'AsaBot 控制台'
  }, [current])

  return (
    <div className="relative flex h-full">
      {/* Soft accent glow behind the top of the content area. */}
      <div className="pointer-events-none fixed inset-x-0 top-0 h-[420px] bg-[radial-gradient(ellipse_70%_60%_at_60%_-10%,var(--bg-glow),transparent_70%)]" />

      <aside className="relative z-10 hidden w-[236px] shrink-0 lg:block">
        <Sidebar path={key} groups={groups} />
      </aside>

      <AnimatePresence>
        {mobileOpen && (
          <>
            <motion.div
              className="fixed inset-0 z-40 bg-overlay backdrop-blur-[2px] lg:hidden"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setMobileOpen(false)}
            />
            <motion.aside
              className="fixed inset-y-0 left-0 z-50 w-[260px] border-r border-border bg-bg lg:hidden"
              initial={{ x: -280 }}
              animate={{ x: 0 }}
              exit={{ x: -280 }}
              transition={softSpring}
            >
              <Sidebar path={key} groups={groups} onNavigate={() => setMobileOpen(false)} />
            </motion.aside>
          </>
        )}
      </AnimatePresence>

      <div className="relative z-0 flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border/60 px-4 lg:hidden">
          <Button variant="ghost" size="icon" aria-label="打开导航" onClick={() => setMobileOpen(true)}>
            <MenuIcon className="size-4.5" />
          </Button>
          <Logo className="size-6" />
          <span className="min-w-0 flex-1 truncate font-semibold tracking-tight">
            {current?.label ?? 'AsaBot'}
          </span>
          <Button variant="ghost" size="icon" aria-label="搜索或跳转" onClick={() => openCommandPalette()}>
            <Search className="size-4" />
          </Button>
        </header>
        <ConnectionBanner />
        <main
          className={cn(
            'min-h-0 flex-1',
            pluginPage ? 'overflow-clip' : 'overflow-y-auto [scrollbar-gutter:stable]',
          )}
        >
          <motion.div
            key={key}
            initial={{ opacity: 0, y: reducedMotion ? 0 : 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={reducedMotion ? { duration: 0 } : { duration: 0.14, ease: 'easeOut' }}
            className={cn(
              'mx-auto w-full max-w-[1180px] px-5 lg:px-10',
              pluginPage ? 'flex h-full min-h-0 flex-col py-4 lg:py-5' : 'py-7 lg:py-9',
            )}
          >
            {pluginPage ? <PluginPageHost path={key} /> : <route.Page />}
          </motion.div>
        </main>
      </div>
      <CommandPalette />
      <OperationsDock />
    </div>
  )
}

function Sidebar({
  path,
  groups,
  onNavigate,
}: {
  path: string
  groups: { label: string; items: NavItem[] }[]
  onNavigate?: () => void
}) {
  const overview = useQuery({ queryKey: ['overview'], queryFn: api.overview })
  const failedPlugins = overview.data?.plugins.failed ?? 0
  const offlineBots = overview.data ? overview.data.bots.filter((bot) => bot.status !== 'online').length : 0
  const badgeFor = (to: string): { count: number; tone: 'danger' | 'warning' } | undefined => {
    if (to === '/plugins' && failedPlugins > 0) return { count: failedPlugins, tone: 'danger' }
    if (to === '/bots' && offlineBots > 0) return { count: offlineBots, tone: 'warning' }
    return undefined
  }
  return (
    <div className="flex h-full flex-col px-3 pt-4 pb-3">
      <div className="flex items-center gap-2.5 px-2 pb-5">
        <Logo />
        <div className="leading-tight">
          <div className="text-[14.5px] font-semibold tracking-[-0.02em]">AsaBot</div>
          <div className="text-[11.5px] text-fg-3">
            {overview.data ? `v${overview.data.version}` : '控制台'}
          </div>
        </div>
      </div>

      <button
        type="button"
        onClick={() => openCommandPalette()}
        className="group mb-5 flex h-9 cursor-pointer items-center gap-2 rounded-[10px] border border-border bg-surface px-2.5 text-[13px] text-fg-3 shadow-card transition-colors hover:border-border-strong hover:text-fg-2"
      >
        <Search className="size-3.5" />
        <span className="flex-1 text-left">搜索或跳转…</span>
        <Kbd>{navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'}</Kbd>
        <Kbd>K</Kbd>
      </button>

      <nav className="flex-1 space-y-5 overflow-y-auto">
        {groups.map((group) => (
          <div key={group.label}>
            <div className="mb-1 px-2.5 text-[11px] font-medium tracking-wide text-fg-3">{group.label}</div>
            <ul className="space-y-0.5">
              {group.items.map((item) => (
                <li key={item.to}>
                  <NavLink
                    item={item}
                    active={item.to === path}
                    badge={badgeFor(item.to)}
                    onNavigate={onNavigate}
                  />
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>

      <div className="space-y-2 border-t border-border pt-3">
        <ConnectionPill />
        <div className="flex items-center justify-between gap-2 px-1">
          <ThemeSwitcher />
          <LogoutButton />
        </div>
      </div>
    </div>
  )
}

function NavLink({
  item,
  active,
  badge,
  onNavigate,
}: {
  item: NavItem
  active: boolean
  badge?: { count: number; tone: 'danger' | 'warning' }
  onNavigate?: () => void
}) {
  const Icon = item.icon
  return (
    <Link
      to={item.to}
      onClick={onNavigate}
      className={cn(
        'relative flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-[13.5px] font-medium transition-colors duration-150',
        active ? 'text-fg' : 'text-fg-2 hover:bg-surface-2/70 hover:text-fg',
      )}
    >
      {active && (
        <motion.span
          layoutId="nav-active"
          transition={spring}
          className="absolute inset-0 rounded-lg border border-border bg-surface shadow-card"
        />
      )}
      <Icon className={cn('relative size-4 transition-colors', active ? 'text-accent' : 'text-fg-3')} />
      <span className="relative flex-1 truncate">{item.label}</span>
      {badge && (
        <span
          className={cn(
            'relative inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full px-1 text-[10.5px] font-semibold tabular',
            badge.tone === 'danger' ? 'bg-danger-soft text-danger' : 'bg-warning-soft text-warning',
          )}
        >
          {badge.count}
        </span>
      )}
    </Link>
  )
}

function ConnectionBanner() {
  const connection = useConnection()
  const reducedMotion = useReducedMotion()
  const [visible, setVisible] = useState(false)
  const disconnectedRef = useRef(false)
  const shownRef = useRef(false)
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    if (connection === 'open') {
      disconnectedRef.current = false
      shownRef.current = false
      window.clearTimeout(timerRef.current)
      timerRef.current = undefined
      setVisible(false)
      return
    }
    if (connection === 'closed') {
      disconnectedRef.current = true
      if (!shownRef.current && timerRef.current === undefined) {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = undefined
          if (disconnectedRef.current) {
            shownRef.current = true
            setVisible(true)
          }
        }, 2500)
      }
    }
  }, [connection])

  useEffect(() => () => window.clearTimeout(timerRef.current), [])

  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          role="status"
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          exit={{ opacity: 0, height: 0 }}
          transition={reducedMotion ? { duration: 0 } : { duration: 0.18 }}
          className="overflow-hidden border-b border-danger/20 bg-danger-soft text-danger"
        >
          <div className="mx-auto flex max-w-[1180px] items-center justify-between gap-3 px-5 py-2 text-[12.5px] lg:px-10">
            <span className="flex items-center gap-2 font-medium">
              <WifiOff className="size-3.5 shrink-0" />与 AsaBot 实时连接已断开，正在尝试自动重连…
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 text-danger hover:bg-danger/10"
              onClick={() => window.location.reload()}
            >
              <RefreshCw className="size-3" />
              刷新
            </Button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

function ConnectionPill() {
  const connection = useConnection()
  const label: Record<typeof connection, ReactNode> = {
    open: '实时连接正常',
    connecting: '正在连接…',
    closed: '连接已断开，重试中',
  }
  const tone = connection === 'open' ? 'success' : connection === 'connecting' ? 'warning' : 'danger'
  return (
    <div className="flex h-8 items-center gap-2 rounded-lg px-2.5 text-[12.5px] text-fg-3">
      <StatusDot tone={tone} pulse={connection === 'open'} />
      <AnimatePresence mode="wait" initial={false}>
        <motion.span
          key={connection}
          initial={{ opacity: 0, y: 3 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -3 }}
          transition={{ duration: 0.15 }}
        >
          {label[connection]}
        </motion.span>
      </AnimatePresence>
    </div>
  )
}

function ThemeSwitcher() {
  const { preference, setPreference } = useTheme()
  const options: { value: ThemePreference; icon: ReactNode; label: string }[] = [
    { value: 'light', icon: <Sun className="size-3.5" />, label: '浅色' },
    { value: 'system', icon: <Monitor className="size-3.5" />, label: '跟随系统' },
    { value: 'dark', icon: <Moon className="size-3.5" />, label: '深色' },
  ]
  return (
    <fieldset
      aria-label="主题"
      className="m-0 inline-flex h-8 min-w-0 items-center rounded-lg border border-border bg-surface-2 p-0.5"
    >
      {options.map((option) => (
        <Tooltip key={option.value} content={option.label}>
          <button
            type="button"
            aria-pressed={preference === option.value}
            aria-label={option.label}
            onClick={() => setPreference(option.value)}
            className={cn(
              'relative flex h-full w-7 cursor-pointer items-center justify-center rounded-md transition-colors',
              preference === option.value ? 'text-fg' : 'text-fg-3 hover:text-fg-2',
            )}
          >
            {preference === option.value && (
              <motion.span
                layoutId="theme-active"
                transition={spring}
                className="absolute inset-0 rounded-md border border-border bg-surface shadow-card"
              />
            )}
            <span className="relative">{option.icon}</span>
          </button>
        </Tooltip>
      ))}
    </fieldset>
  )
}

function LogoutButton() {
  const client = useQueryClient()
  const logout = useMutation({
    mutationFn: api.logout,
    onSettled: () => {
      resetSession(client, false)
    },
  })
  return (
    <Tooltip content="退出登录">
      <Button
        variant="ghost"
        size="icon"
        aria-label="退出登录"
        loading={logout.isPending}
        onClick={() => logout.mutate()}
      >
        <LogOut className="size-4" />
      </Button>
    </Tooltip>
  )
}
