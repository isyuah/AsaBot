import { Button, Field, Input } from '@asabot/panel-ui'
import { useEffect, useState } from 'react'
import type { PlaygroundInteractionState } from '../lib/types.ts'

interface Props {
  interaction: PlaygroundInteractionState
  userId: string
  activeGroup: string | null
  submitting: boolean
  onAction(action: string, data?: unknown): void
}

export function PlaygroundInteraction({ interaction, userId, activeGroup, submitting, onAction }: Props) {
  const { card, group, creator } = interaction
  const { view } = card
  const deadline = view.kind === 'poll' ? view.snapshot.endsAt : card.endsAt
  const [now, setNow] = useState(Date.now)
  const [selected, setSelected] = useState<string[]>([])
  const closed = card.closed || !interaction.handled || (deadline !== undefined && now >= deadline)
  const otherChannel = activeGroup !== group || (group === null && creator !== userId)
  useEffect(() => {
    if (!deadline || closed) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [deadline, closed])
  const choices = view.kind === 'multiSelect' || view.kind === 'poll' ? view.options : []
  function toggle(id: string) {
    if (view.kind === 'poll' && !view.multiple) return setSelected([id])
    setSelected((ids) => (ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id]))
  }
  const valid =
    view.kind === 'multiSelect'
      ? selected.length >= view.min && selected.length <= view.max
      : selected.length > 0
  return (
    <form
      className="w-full min-w-0 space-y-2 rounded-xl border border-border bg-surface p-3 text-[13px] text-fg"
      onSubmit={(event) => {
        event.preventDefault()
        if (view.kind === 'form') {
          const form = new FormData(event.currentTarget)
          const fields = view.fields.filter((field) => !field.disabled)
          onAction(
            'submit',
            Object.fromEntries(
              fields.map((field) => [
                field.name,
                field.type === 'multiSelect' ? form.getAll(field.name) : form.get(field.name),
              ]),
            ),
          )
        } else if (valid) onAction(view.kind === 'poll' ? 'vote' : 'submit', selected)
      }}
    >
      <div className="font-semibold break-words">{view.title}</div>
      {'prompt' in view && view.prompt && <p className="text-fg-2">{view.prompt}</p>}
      {view.kind === 'menu' && <p className="text-fg-2">{view.path.join(' / ')}</p>}
      {view.kind === 'paginate' && <p className="text-fg-2">第 {view.page} 页</p>}
      {view.kind === 'poll' && <p className="text-fg-2">投票码 {view.snapshot.code}</p>}
      {view.kind === 'multiSelect' && (
        <p className="text-fg-2">
          选择 {view.min} 至 {view.max} 项
        </p>
      )}
      <fieldset
        disabled={closed || otherChannel || submitting}
        className="min-w-0 space-y-2 disabled:opacity-60"
      >
        {view.kind === 'form' && (
          <>
            {view.description && <p className="text-fg-2">{view.description}</p>}
            {view.fields.map((field) => (
              <Field key={field.name} label={field.label} required={field.required} error={field.error}>
                {field.disabled ? (
                  <span className="text-fg-2">{field.displayValue}</span>
                ) : field.type === 'select' || field.type === 'multiSelect' || field.type === 'boolean' ? (
                  <select
                    name={field.name}
                    multiple={field.type === 'multiSelect'}
                    required={field.required}
                    defaultValue={
                      Array.isArray(field.defaultValue)
                        ? field.defaultValue.map(String)
                        : String(field.defaultValue ?? '')
                    }
                    className="w-full rounded-lg border border-border bg-surface p-2 text-fg"
                  >
                    {field.type !== 'multiSelect' && <option value="">请选择</option>}
                    {(field.type === 'boolean'
                      ? [
                          { id: 'true', label: '是' },
                          { id: 'false', label: '否' },
                        ]
                      : (field.options ?? [])
                    ).map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                ) : field.multiline ? (
                  <textarea
                    name={field.name}
                    defaultValue={String(field.defaultValue ?? '')}
                    required={field.required}
                    placeholder={field.placeholder}
                    className="w-full rounded-lg border border-border bg-surface p-2 text-fg"
                  />
                ) : (
                  <Input
                    name={field.name}
                    type={field.type}
                    defaultValue={String(field.defaultValue ?? '')}
                    placeholder={field.placeholder}
                    min={field.min}
                    max={field.max}
                    required={field.required}
                    step="any"
                  />
                )}
              </Field>
            ))}
          </>
        )}
        {choices.map((option) => (
          <label key={option.id} className="flex items-center gap-2">
            <input
              type={view.kind === 'poll' && !view.multiple ? 'radio' : 'checkbox'}
              name="option"
              checked={selected.includes(option.id)}
              onChange={() => toggle(option.id)}
            />
            {option.label}
            {view.kind === 'poll' && (
              <span className="ml-auto tabular text-fg-3">
                {view.snapshot.counts.find((row) => row.id === option.id)?.count} 票
              </span>
            )}
          </label>
        ))}
        <div className="flex flex-wrap gap-1.5">
          {card.actions.map(({ id, label }) => {
            if (id === 'close' && userId !== creator) return null
            const submit = id === 'submit' || id === 'vote'
            return (
              <Button
                key={id}
                type={submit ? 'submit' : 'button'}
                size="sm"
                variant={submit || id === 'yes' ? 'primary' : 'secondary'}
                disabled={submit && view.kind !== 'form' && !valid}
                onClick={
                  submit
                    ? undefined
                    : () => (id.startsWith('select:') ? onAction('select', id.slice(7)) : onAction(id))
                }
              >
                {label}
              </Button>
            )
          })}
        </div>
      </fieldset>
      <div className="text-[11px] break-words text-fg-3">
        操作者 {userId} ·{' '}
        {closed
          ? '已结束'
          : otherChannel
            ? '已切换会话'
            : submitting
              ? '提交中…'
              : deadline
                ? `剩余 ${Math.ceil((deadline - now) / 1000)} 秒`
                : '等待操作'}
      </div>
    </form>
  )
}
