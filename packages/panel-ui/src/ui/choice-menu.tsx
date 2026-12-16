import * as Dropdown from '@radix-ui/react-dropdown-menu'
import { Check, ChevronDown } from 'lucide-react'
import { Button } from './button.tsx'
import { Menu, MenuSeparator } from './misc.tsx'

function BulkAction({
  children,
  disabled,
  onSelect,
}: {
  children: string
  disabled: boolean
  onSelect: () => void
}) {
  // Keep the focused action in the menu's arrow-key order after it disables itself.
  return (
    <Dropdown.Item
      aria-disabled={disabled}
      onSelect={(event) => {
        event.preventDefault()
        if (!disabled) onSelect()
      }}
      className="flex h-7 cursor-pointer items-center rounded-lg px-2.5 text-[12.5px] font-medium text-fg-2 outline-none select-none aria-disabled:cursor-not-allowed aria-disabled:opacity-50 data-[highlighted]:bg-surface-2 data-[highlighted]:text-fg"
    >
      {children}
    </Dropdown.Item>
  )
}

export function ChoiceMenu({
  id,
  choices,
  value,
  onChange,
}: {
  id: string
  choices: readonly unknown[]
  value: unknown[]
  onChange: (value: unknown[]) => void
}) {
  const selected = new Set(value)
  const remaining = choices.filter((item) => !selected.has(item))

  return (
    <Menu
      align="start"
      trigger={
        <Button
          id={id}
          type="button"
          variant="ghost"
          size="sm"
          disabled={!choices.length}
          className="group data-[state=open]:bg-accent-soft data-[state=open]:text-accent-soft-fg"
        >
          选择
          <ChevronDown
            className="size-3.5 motion-safe:transition-transform group-data-[state=open]:rotate-180"
            aria-hidden="true"
          />
        </Button>
      }
    >
      <div className="flex max-h-[calc(var(--radix-dropdown-menu-content-available-height)-1rem)] w-56 max-w-[calc(100vw-2rem)] flex-col">
        <div className="max-h-96 overflow-y-auto overscroll-contain">
          {choices.map((item) => (
            <Dropdown.CheckboxItem
              key={String(item)}
              checked={selected.has(item)}
              onSelect={(event) => event.preventDefault()}
              onCheckedChange={(checked) =>
                onChange(checked ? [...value, item] : value.filter((entry) => entry !== item))
              }
              className="group flex min-h-8 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] leading-snug wrap-anywhere text-fg-2 outline-none select-none data-[highlighted]:bg-surface-2 data-[state=checked]:text-fg"
            >
              <span
                aria-hidden="true"
                className="flex size-4 shrink-0 items-center justify-center rounded-[5px] border border-border-strong text-accent-fg transition-colors group-data-[state=checked]:border-accent group-data-[state=checked]:bg-accent"
              >
                <Dropdown.ItemIndicator>
                  <Check className="size-3" strokeWidth={3} />
                </Dropdown.ItemIndicator>
              </span>
              {String(item)}
            </Dropdown.CheckboxItem>
          ))}
        </div>
        <MenuSeparator />
        <div className="flex shrink-0 items-center gap-1">
          <span className="mr-auto pl-2.5 text-xs text-fg-2 tabular" aria-live="polite">
            已选 {choices.length - remaining.length} / {choices.length}
          </span>
          <BulkAction disabled={!remaining.length} onSelect={() => onChange([...value, ...remaining])}>
            全选
          </BulkAction>
          <BulkAction disabled={!value.length} onSelect={() => onChange([])}>
            全不选
          </BulkAction>
        </div>
      </div>
    </Menu>
  )
}
