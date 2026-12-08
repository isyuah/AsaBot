import * as Popover from '@radix-ui/react-popover'
import { Check, ChevronDown, MessagesSquare, Search, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { softSpring } from './motion.ts'
import type { SchemaOption, SchemaOptions } from './types.ts'
import { Button } from './ui/button.tsx'
import { Input } from './ui/input.tsx'
import { Spinner } from './ui/primitives.tsx'
import { cn } from './utils.ts'

/** 与 core 的 parseTarget 保持同样宽松的形态检查，用于选择器里的“自定义目标”。 */
const targetPattern = /^[^:\s]+(?::[^:\s]+)?:(?:group|private|group-thread|private-thread):[^\s]+$/

function labelText(option: SchemaOption): string {
  return typeof option.label === 'string' ? option.label : option.value
}

function matches(option: SchemaOption, query: string): boolean {
  const text = [labelText(option), option.description, option.group, option.keywords]
    .filter((value): value is string => typeof value === 'string')
    .join('\n')
    .toLowerCase()
  return text.includes(query)
}

type Entry = { kind: 'option'; option: SchemaOption } | { kind: 'custom'; value: string }

/**
 * 会话目标选择器：搜索已知会话，或在输入框里直接填完整目标。
 * 触发器、弹层和键盘行为与面板其他 Select 保持一致。
 */
export function TargetPicker({
  id,
  value,
  options,
  placeholder = '选择会话目标',
  clearable = false,
  invalid = false,
  disabled = false,
  ariaLabel = '选择会话目标',
  onChange,
}: {
  id?: string
  value: string | undefined
  options: SchemaOptions
  placeholder?: string
  clearable?: boolean
  invalid?: boolean
  disabled?: boolean
  ariaLabel?: string
  onChange: (value: string | undefined) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const listId = useId()
  const list = useRef<HTMLDivElement>(null)

  const choices = options.state === 'ready' ? options.options : []
  const selected = choices.find((option) => option.value === value)
  const trimmed = query.trim().toLowerCase()
  const filtered = useMemo(
    () => (trimmed ? choices.filter((option) => matches(option, trimmed)) : choices),
    [choices, trimmed],
  )
  const custom = query.trim()
  const showCustom = custom !== '' && !choices.some((option) => option.value === custom)
  const customValid = targetPattern.test(custom)
  const entries: Entry[] = [
    ...filtered.map((option): Entry => ({ kind: 'option', option })),
    ...(showCustom ? [{ kind: 'custom', value: custom } as Entry] : []),
  ]

  useEffect(() => {
    if (active < 0) return
    list.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const pick = (next: string) => {
    onChange(next)
    setOpen(false)
  }

  const choose = (entry: Entry | undefined) => {
    if (!entry) return
    if (entry.kind === 'option') pick(entry.option.value)
    else if (customValid) pick(entry.value)
  }

  const triggerLabel = selected
    ? selected.label
    : value
      ? value
      : options.state === 'loading'
        ? '正在加载会话…'
        : options.state === 'error'
          ? '无法加载会话'
          : placeholder

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        setActive(0)
        if (!next) setQuery('')
      }}
    >
      <Popover.Trigger asChild disabled={disabled}>
        <button
          id={id}
          type="button"
          aria-label={ariaLabel}
          aria-invalid={invalid}
          aria-controls={open ? listId : undefined}
          className={cn(
            'group inline-flex h-9 w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-[10px] border border-border bg-surface px-3 text-[13.5px] text-fg shadow-card outline-none transition-[border-color,box-shadow] hover:border-border-strong focus-visible:border-accent focus-visible:shadow-[0_0_0_3px_var(--ring)] data-[state=open]:border-accent disabled:cursor-not-allowed disabled:opacity-60 aria-[invalid=true]:border-danger',
          )}
        >
          <MessagesSquare aria-hidden="true" className="size-4 shrink-0 text-fg-3" />
          <span className={cn('min-w-0 flex-1 truncate text-left', !value && 'text-fg-3')}>
            {triggerLabel}
          </span>
          <ChevronDown
            aria-hidden="true"
            className="size-3.5 shrink-0 text-fg-3 motion-safe:transition-transform group-data-[state=open]:rotate-180"
          />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className="z-50 w-[min(28rem,var(--radix-popover-content-available-width))] overflow-hidden rounded-xl border border-border bg-surface shadow-pop outline-none motion-safe:data-[state=open]:animate-[pop-in_160ms_cubic-bezier(0.16,1,0.3,1)]"
          onOpenAutoFocus={() => setActive(0)}
        >
          <div className="border-b border-border p-2">
            <Input
              icon={<Search />}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setActive(0)
              }}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown') {
                  event.preventDefault()
                  setActive((index) => Math.min(index + 1, Math.max(entries.length - 1, 0)))
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault()
                  setActive((index) => Math.max(index - 1, 0))
                } else if (event.key === 'Enter') {
                  event.preventDefault()
                  choose(entries[active])
                }
              }}
              placeholder="搜索会话，或输入完整目标"
              aria-label="搜索会话目标"
              aria-controls={listId}
              aria-autocomplete="list"
            />
          </div>
          <div
            ref={list}
            id={listId}
            role="listbox"
            aria-label="会话目标"
            className="max-h-72 overflow-y-auto overscroll-contain p-1"
          >
            {options.state === 'loading' ? (
              <div className="flex items-center gap-2 px-3 py-6 text-[12.5px] text-fg-3">
                <Spinner className="size-4" />
                正在加载会话…
              </div>
            ) : options.state === 'error' ? (
              <div className="flex items-center justify-between gap-3 px-3 py-3 text-[12.5px] text-fg-3">
                无法加载会话
                <Button size="sm" variant="ghost" onClick={options.retry}>
                  重试
                </Button>
              </div>
            ) : entries.length === 0 ? (
              <p className="px-3 py-6 text-[12.5px] leading-relaxed text-fg-3">
                {choices.length === 0
                  ? '还没有有消息记录的会话，可以直接输入完整目标。'
                  : '没有匹配的会话，可以直接输入完整目标。'}
              </p>
            ) : (
              entries.map((entry, index) => {
                if (entry.kind === 'custom') {
                  return (
                    <button
                      key="custom"
                      type="button"
                      role="option"
                      aria-selected={false}
                      tabIndex={-1}
                      data-active={index === active}
                      onMouseEnter={() => setActive(index)}
                      onClick={() => choose(entry)}
                      disabled={!customValid}
                      className={cn(
                        'mt-1 w-full cursor-pointer rounded-lg border border-dashed border-border px-2.5 py-2 text-left transition-colors',
                        'hover:border-border-strong hover:bg-surface-2/70 disabled:cursor-not-allowed disabled:opacity-60',
                        index === active && 'border-accent bg-accent-soft/50',
                      )}
                    >
                      <span className="block text-[12.5px] font-medium text-fg">
                        {customValid ? '使用自定义目标' : '目标格式不正确'}
                      </span>
                      <span className="mt-0.5 block truncate font-mono text-[11.5px] text-fg-3">
                        {entry.value}
                      </span>
                      {!customValid && (
                        <span className="mt-1 block text-[11.5px] text-fg-3">
                          格式：platform[:selfId]:group|private:id
                        </span>
                      )}
                    </button>
                  )
                }
                const { option } = entry
                const heading = option.group
                const previous = index > 0 ? entries[index - 1] : undefined
                const previousGroup = previous?.kind === 'option' ? previous.option.group : undefined
                return (
                  <div key={option.value}>
                    {heading && heading !== previousGroup && (
                      <div className="px-2.5 pt-2 pb-1 text-[11px] font-medium text-fg-3">{heading}</div>
                    )}
                    <button
                      type="button"
                      role="option"
                      aria-selected={option.value === value}
                      tabIndex={-1}
                      data-active={index === active}
                      disabled={option.disabled}
                      onMouseEnter={() => setActive(index)}
                      onClick={() => choose(entry)}
                      className={cn(
                        'flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
                        'hover:bg-surface-2/70 disabled:cursor-not-allowed disabled:opacity-50',
                        index === active && 'bg-accent-soft/60',
                        option.value === value && 'font-medium',
                      )}
                    >
                      <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
                        {option.value === value && (
                          <Check aria-hidden="true" className="size-3.5 text-accent" strokeWidth={2.5} />
                        )}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] text-fg">{option.label}</span>
                        {option.description && (
                          <span className="mt-0.5 block truncate font-mono text-[11px] text-fg-3">
                            {option.description}
                          </span>
                        )}
                      </span>
                    </button>
                  </div>
                )
              })
            )}
          </div>
          {clearable && value !== undefined && (
            <div className="border-t border-border p-1">
              <Button
                variant="ghost"
                size="sm"
                className="w-full justify-start"
                onClick={() => {
                  onChange(undefined)
                  setOpen(false)
                }}
              >
                <X className="size-3.5" />
                清除选择
              </Button>
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

/** 表单里的字符串数组目标：用可读标签展示 chip，通过 TargetPicker 添加新目标。 */
export function TargetListControl({
  id,
  value,
  options,
  onChange,
}: {
  id?: string
  value: string[]
  options: SchemaOptions
  onChange: (value: string[]) => void
}) {
  const reduced = useReducedMotion()
  const choices = options.state === 'ready' ? options.options : []
  const add = (next: string | undefined) => {
    if (next && !value.includes(next)) onChange([...value, next])
  }
  return (
    <div className="space-y-2.5">
      <AnimatePresence initial={false}>
        {value.map((item, index) => {
          const option = choices.find((choice) => choice.value === item)
          return (
            <motion.div
              key={item}
              layout
              initial={reduced ? { opacity: 0 } : { opacity: 0, y: -6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.97 }}
              transition={softSpring}
              className="flex items-center gap-2 rounded-[10px] border border-border bg-surface-2/40 px-3 py-2"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] text-fg">{option?.label ?? item}</span>
                <span className="mt-0.5 block truncate font-mono text-[11px] text-fg-3">{item}</span>
              </span>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`删除第 ${index + 1} 个目标`}
                onClick={() => onChange(value.filter((_, i) => i !== index))}
              >
                <X className="size-3.5" />
              </Button>
            </motion.div>
          )
        })}
      </AnimatePresence>
      <TargetPicker
        id={id}
        value={undefined}
        options={options}
        placeholder={value.length === 0 ? '选择或输入会话目标' : '继续添加会话目标'}
        ariaLabel="添加会话目标"
        onChange={add}
      />
    </div>
  )
}
