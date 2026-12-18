import { type AnchorHTMLAttributes, type MouseEvent, useSyncExternalStore } from 'react'

// A minimal history router: the panel has a handful of flat pages, and owning the router keeps page transitions
// fully under our control (the shell animates on `usePath()` changes).

const listeners = new Set<() => void>()
let currentUrl = typeof window !== 'undefined' ? window.location.pathname + window.location.search : '/'
let popstateBound = false

function confirmLeaveIfDirty(): boolean {
  if (typeof document === 'undefined' || document.documentElement.dataset.asabotDirty !== '1') return true
  return window.confirm('当前页面有未保存的修改，确定要离开吗？')
}

function handlePopState(): void {
  const nextUrl = window.location.pathname + window.location.search
  if (nextUrl === currentUrl) return
  if (!confirmLeaveIfDirty()) {
    window.history.pushState(null, '', currentUrl)
    return
  }
  currentUrl = nextUrl
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (!popstateBound) {
    window.addEventListener('popstate', handlePopState)
    popstateBound = true
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && popstateBound) {
      window.removeEventListener('popstate', handlePopState)
      popstateBound = false
    }
  }
}

export function navigate(path: string, options?: { force?: boolean; replace?: boolean }): void {
  if (path === window.location.pathname + window.location.search) return
  if (!options?.force && !confirmLeaveIfDirty()) return
  if (options?.replace) window.history.replaceState(null, '', path)
  else window.history.pushState(null, '', path)
  currentUrl = window.location.pathname + window.location.search
  for (const listener of listeners) listener()
}

export function usePath(): string {
  return useSyncExternalStore(subscribe, () => window.location.pathname)
}

export function Link({ to, onClick, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) {
  return (
    <a
      {...props}
      href={to}
      onClick={(event: MouseEvent<HTMLAnchorElement>) => {
        onClick?.(event)
        // Let the browser handle new-tab / modified clicks.
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey)
          return
        event.preventDefault()
        navigate(to)
      }}
    />
  )
}

export function useLocation(): string {
  return useSyncExternalStore(subscribe, () => window.location.pathname + window.location.search)
}
