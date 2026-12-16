import { Check, Copy, TriangleAlert } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useEffect, useRef, useState } from 'react'
import { snappy } from './motion.ts'
import { Button } from './ui/button.tsx'
import { cn } from './utils.ts'

type CopyStatus = 'idle' | 'copied' | 'failed'

async function writeClipboard(value: string): Promise<void> {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(value)
      return
    } catch {
      // Fall through to the legacy path when the clipboard API is denied or unavailable.
    }
  }
  const field = document.createElement('textarea')
  field.value = value
  field.setAttribute('readonly', '')
  field.style.position = 'fixed'
  field.style.opacity = '0'
  document.body.append(field)
  field.select()
  const copied = document.execCommand('copy')
  field.remove()
  if (!copied) throw new Error('Copy is unavailable')
}

/**
 * Copies a value with inline feedback: the icon swaps to a check on success and a warning on failure.
 * The full value is never rendered; the caller decides where the surrounding text lives.
 */
export function CopyButton({
  value,
  label = '复制',
  size = 'icon-sm',
  className,
}: {
  value: string
  label?: string
  size?: 'icon' | 'icon-sm'
  className?: string
}) {
  const [status, setStatus] = useState<CopyStatus>('idle')
  const timer = useRef<number | undefined>(undefined)
  const reduced = useReducedMotion()

  useEffect(() => () => window.clearTimeout(timer.current), [])

  const copy = async () => {
    try {
      await writeClipboard(value)
      setStatus('copied')
    } catch {
      setStatus('failed')
    }
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setStatus('idle'), 1600)
  }

  const title = status === 'copied' ? '已复制' : status === 'failed' ? '复制失败，请手动选择复制' : label

  return (
    <Button
      type="button"
      variant="ghost"
      size={size}
      className={cn(
        'shrink-0',
        status === 'copied' && 'text-success',
        status === 'failed' && 'text-danger',
        className,
      )}
      aria-label={title}
      title={title}
      onClick={() => void copy()}
    >
      <AnimatePresence mode="wait" initial={false}>
        <motion.span
          key={status}
          initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.75 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.75 }}
          transition={snappy}
          className="inline-flex"
        >
          {status === 'copied' ? (
            <Check className="size-3.5" strokeWidth={2.5} />
          ) : status === 'failed' ? (
            <TriangleAlert className="size-3.5" />
          ) : (
            <Copy className="size-3.5" />
          )}
        </motion.span>
      </AnimatePresence>
    </Button>
  )
}
