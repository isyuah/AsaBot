import { Braces, ChevronDown, Plus, RotateCcw, Trash2, X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { softSpring } from './motion.ts'
import { TargetListControl, TargetPicker } from './target-picker.tsx'
import type { JsonSchema, SchemaOptions, SchemaOptionsResolver } from './types.ts'
import { Button } from './ui/button.tsx'
import { ChoiceMenu } from './ui/choice-menu.tsx'
import { Field, Input, Textarea } from './ui/input.tsx'
import { Select } from './ui/select.tsx'
import { Switch } from './ui/switch.tsx'
import { cn, createUuid } from './utils.ts'

type Value = unknown
type Issues = Record<string, string>

export type { SchemaOptions, SchemaOptionsResolver } from './types.ts'

const primitives = new Set(['string', 'number', 'integer', 'boolean'])
/** Keys whose values the server masks; mirrors the redaction list of the backend. */
const secretKeys = new Set(['accessToken', 'token', 'password', 'apiToken', 'appSecret'])

let activeDirtyForms = 0

function syncDirtyState(delta: number) {
  activeDirtyForms = Math.max(0, activeDirtyForms + delta)
  if (typeof document !== 'undefined') {
    if (activeDirtyForms > 0) document.documentElement.dataset.asabotDirty = '1'
    else delete document.documentElement.dataset.asabotDirty
  }
}

/**
 * The field type, with one addition: `scalar` for an anyOf of primitives (e.g. durations accepted as 30000 or
 * "30s"), edited as text where a purely numeric entry is stored as a number.
 */
function typeOf(schema: JsonSchema): string | undefined {
  if (Array.isArray(schema.type)) return schema.type.find((type) => type !== 'null')
  if (schema.type === undefined && schema.anyOf?.every((option) => primitives.has(typeOf(option) ?? '')))
    return 'scalar'
  return schema.type
}

/** Whether every field of this schema can be rendered as a form control (otherwise fall back to JSON). */
/** Labelled choices: the standard JSON Schema idiom `oneOf: [{ const, title }]`. */
function labelledChoices(schema: JsonSchema): { value: unknown; label: string }[] | undefined {
  if (!schema.oneOf?.length || !schema.oneOf.every((option) => option.const !== undefined)) return undefined
  return schema.oneOf.map((option) => ({ value: option.const, label: option.title ?? String(option.const) }))
}

function isSupported(schema: JsonSchema): boolean {
  const type = typeOf(schema)
  if (schema.enum || schema.const !== undefined || labelledChoices(schema)) return true
  if (type === 'scalar' || primitives.has(type ?? '')) return true
  if (type === 'array') {
    const item = schema.items ? typeOf(schema.items) : undefined
    if (item === 'object') return isSupported(schema.items as JsonSchema)
    return item === 'string' || item === 'number' || item === 'integer'
  }
  if (type === 'object') return Object.values(schema.properties ?? {}).every(isSupported)
  return false
}

function defaultsOf(schema: JsonSchema): Value {
  if (schema.const !== undefined) return schema.const
  if (schema.default !== undefined) return schema.default
  if (typeOf(schema) === 'object') {
    return Object.fromEntries(
      Object.entries(schema.properties ?? {}).map(([key, child]) => [key, defaultsOf(child)]),
    )
  }
  return undefined
}

function setAt(value: Value, path: string[], next: Value): Value {
  if (path.length === 0) return next
  const [head, ...rest] = path as [string, ...string[]]
  if (Array.isArray(value)) {
    const copy = [...value]
    copy[Number(head)] = setAt(copy[Number(head)], rest, next)
    return copy
  }
  const base = value && typeof value === 'object' ? (value as Record<string, Value>) : {}
  return { ...base, [head]: setAt(base[head], rest, next) }
}

/** Server issue paths look like `a.b[0].c`; the form keys fields by `a.b.0.c`. */
function normalizeIssueKeys(issues: Issues): Issues {
  return Object.fromEntries(
    Object.entries(issues).map(([path, message]) => [path.replace(/\[(\d+)\]/g, '.$1'), message]),
  )
}

function defaultHint(schema: JsonSchema): string | undefined {
  const value = schema.default
  if (value === undefined || value === '' || typeof value === 'object') return undefined
  return `默认 ${String(value)}`
}

function choiceCountError(schema: JsonSchema, value: Value): string | undefined {
  if (!schema.items?.enum || !Array.isArray(value)) return
  if (schema.minItems !== undefined && value.length < schema.minItems) return `至少选择 ${schema.minItems} 项`
  if (schema.maxItems !== undefined && value.length > schema.maxItems) return `最多选择 ${schema.maxItems} 项`
}

function getAt(value: Value, path: string[]): Value {
  return path.reduce<Value>(
    (current, key) =>
      current && typeof current === 'object' ? (current as Record<string, Value>)[key] : undefined,
    value,
  )
}

/**
 * Renders a config form from its JSON Schema (generated server-side by z.toJSONSchema). Objects, primitives, enums,
 * primitive unions, primitive arrays and arrays of objects get real controls; anything else falls back to a JSON
 * editor so no config is uneditable.
 */
export function SchemaForm({
  schema,
  value,
  issues: rawIssues,
  saving,
  onSubmit,
  resolveOptions,
  note = '保存后写回配置文件并重载插件',
  submitLabel = '保存并重载',
  submitWhenPristine = false,
}: {
  schema: JsonSchema
  value: Value
  issues: Issues
  saving: boolean
  onSubmit: (value: Value) => void
  resolveOptions?: SchemaOptionsResolver
  note?: ReactNode
  submitWhenPristine?: boolean
  submitLabel?: string
}) {
  const issues = useMemo(() => normalizeIssueKeys(rawIssues), [rawIssues])
  const initialText = JSON.stringify(value ?? defaultsOf(schema))
  const initial = useMemo<Value>(
    () => (initialText === undefined ? undefined : JSON.parse(initialText)),
    [initialText],
  )
  const supported = useMemo(() => isSupported(schema), [schema])
  const [draft, setDraft] = useState<Value>(initial)
  const [jsonMode, setJsonMode] = useState(!supported)
  const [jsonText, setJsonText] = useState(() => JSON.stringify(initial, null, 2))
  const [jsonError, setJsonError] = useState<string | null>(null)
  const formRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setDraft(initial)
    setJsonText(JSON.stringify(initial, null, 2))
  }, [initial])

  const dirty = jsonMode
    ? jsonText !== JSON.stringify(initial, null, 2)
    : JSON.stringify(draft) !== JSON.stringify(initial)

  useEffect(() => {
    if (!dirty) return
    syncDirtyState(1)
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      syncDirtyState(-1)
      window.removeEventListener('beforeunload', onBeforeUnload)
    }
  }, [dirty])

  useEffect(() => {
    const keys = Object.keys(issues)
    if (keys.length === 0) return
    const firstKey = keys[0]
    const findTarget = (): HTMLElement | null => {
      const root = formRef.current
      if (!root) return null
      if (firstKey) {
        const id = `field-${firstKey.replace(/\./g, '-')}`
        const selector = `#${typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id}`
        const byId = root.querySelector<HTMLElement>(selector)
        if (byId) return byId
      }
      return root.querySelector<HTMLElement>('[aria-invalid="true"]')
    }
    const focusTarget = (target: HTMLElement) => {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' })
      if (typeof target.focus === 'function') target.focus({ preventScroll: true })
    }
    const immediate = findTarget()
    if (immediate) {
      focusTarget(immediate)
      return
    }
    // Wait a frame when a collapsed ObjectFieldset expands in response to the same `issues` update.
    const frame = window.requestAnimationFrame(() => {
      const delayed = findTarget()
      if (delayed) focusTarget(delayed)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [issues])

  const submit = () => {
    if (!jsonMode) return onSubmit(draft)
    let value: Value
    try {
      value = JSON.parse(jsonText)
    } catch {
      setJsonError('不是合法的 JSON')
      return
    }
    setJsonError(null)
    onSubmit(value)
  }

  return (
    <div ref={formRef}>
      <div className="mb-4 flex items-center justify-between">
        <p className="text-[12.5px] text-fg-3">{note}</p>
        {supported && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              if (!jsonMode) setJsonText(JSON.stringify(draft, null, 2))
              else {
                try {
                  setDraft(JSON.parse(jsonText))
                  setJsonError(null)
                } catch {
                  setJsonError('JSON 有误，无法切回表单')
                  return
                }
              }
              setJsonMode(!jsonMode)
            }}
          >
            <Braces className="size-3.5" />
            {jsonMode ? '表单' : 'JSON'}
          </Button>
        )}
      </div>

      <AnimatePresence mode="wait" initial={false}>
        {jsonMode ? (
          <motion.div
            key="json"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
          >
            <Textarea
              value={jsonText}
              onChange={(event) => setJsonText(event.target.value)}
              spellCheck={false}
              className="min-h-64 font-mono text-[12.5px]"
              aria-invalid={jsonError !== null}
            />
            {jsonError && <p className="mt-1.5 text-[12px] text-danger">{jsonError}</p>}
            {Object.keys(issues).length > 0 && (
              <ul className="mt-3 space-y-1 rounded-xl bg-danger-soft px-3 py-2.5 text-[12.5px] text-danger">
                {Object.entries(issues).map(([path, message]) => (
                  <li key={path}>
                    <span className="font-mono">{path || '(根)'}</span>：{message}
                  </li>
                ))}
              </ul>
            )}
          </motion.div>
        ) : (
          <motion.div
            key="form"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            className="space-y-5"
          >
            <SchemaFields
              schema={schema}
              value={draft}
              path={[]}
              issues={issues}
              resolveOptions={resolveOptions}
              onChange={(path, next) => setDraft((current: Value) => setAt(current, path, next))}
            />
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {(dirty || submitWhenPristine) && (
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 12 }}
            transition={softSpring}
            className="sticky bottom-0 mt-6 -mx-6 flex items-center justify-between gap-3 border-t border-border bg-surface/90 px-6 py-3 backdrop-blur"
          >
            <span className="text-[12.5px] text-fg-3">{dirty ? '有未保存的修改' : '填写完成后保存'}</span>
            <div className="flex gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setDraft(initial)
                  setJsonText(JSON.stringify(initial, null, 2))
                  setJsonError(null)
                }}
              >
                <RotateCcw className="size-3.5" />
                还原
              </Button>
              <Button variant="primary" size="sm" loading={saving} onClick={submit}>
                {submitLabel}
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

function SchemaFields({
  schema,
  value,
  path,
  issues,
  resolveOptions,
  onChange,
}: {
  schema: JsonSchema
  value: Value
  path: string[]
  issues: Issues
  resolveOptions?: SchemaOptionsResolver
  onChange: (path: string[], value: Value) => void
}) {
  const properties = Object.entries(schema.properties ?? {})
  if (properties.length === 0) return <p className="text-[13px] text-fg-3">这个插件没有可配置项。</p>
  return (
    <>
      {properties.map(([key, child]) => {
        const childPath = [...path, key]
        const id = `field-${childPath.join('-')}`
        const label = child.title ?? key
        const required = schema.required?.includes(key) && child.default === undefined
        const current = value != null && !Object.hasOwn(value, key) ? child.default : getAt(value, [key])
        const error = issues[childPath.join('.')] ?? choiceCountError(child, current)
        const type = typeOf(child)
        // Constants (e.g. a discriminator like type: 'forward') are filled in by defaultsOf, not edited.
        if (child.const !== undefined) return null

        if (type === 'array' && child.items?.['x-asabot-options']?.source === 'targets' && resolveOptions) {
          const source = child.items['x-asabot-options']
          return (
            <Field
              key={key}
              label={label}
              hint={child.description}
              error={error}
              required={required}
              htmlFor={id}
            >
              <TargetListControl
                id={id}
                value={
                  Array.isArray(current)
                    ? current.filter((item): item is string => typeof item === 'string')
                    : []
                }
                options={resolveOptions(source)}
                onChange={(next) => onChange(childPath, next)}
              />
            </Field>
          )
        }

        if (type === 'array' && child.items && typeOf(child.items) === 'object') {
          const itemSchema = child.items
          return (
            <Field key={key} label={label} hint={child.description} error={error} htmlFor={id}>
              <ObjectListControl
                schema={itemSchema}
                value={Array.isArray(current) ? current : []}
                path={childPath}
                issues={issues}
                resolveOptions={resolveOptions}
                onChange={onChange}
              />
            </Field>
          )
        }

        if (type === 'object' && !child.enum) {
          return (
            <ObjectFieldset
              key={key}
              label={label}
              schema={child}
              value={current}
              path={childPath}
              issues={issues}
              resolveOptions={resolveOptions}
              onChange={onChange}
            />
          )
        }

        if (type === 'boolean') {
          return (
            <div
              key={key}
              className="flex items-start justify-between gap-4 rounded-xl border border-border px-4 py-3"
            >
              <div>
                <label htmlFor={id} className="text-[13px] font-medium text-fg">
                  {label}
                </label>
                {child.description && <p className="mt-0.5 text-[12px] text-fg-3">{child.description}</p>}
                {error && <p className="mt-0.5 text-[12px] text-danger">{error}</p>}
              </div>
              <Switch
                aria-label={label}
                checked={current === true}
                onCheckedChange={(checked) => onChange(childPath, checked)}
              />
            </div>
          )
        }

        const source = type === 'string' ? child['x-asabot-options'] : undefined
        const isSecret = secretKeys.has(key) || child.writeOnly === true
        const hint = isSecret
          ? [child.description, '留空或保持原样则不修改当前密钥，输入新值将覆盖'].filter(Boolean).join(' · ')
          : child.description
        return (
          <Field key={key} label={label} hint={hint} error={error} required={required} htmlFor={id}>
            {source?.source === 'targets' && resolveOptions ? (
              <TargetPicker
                id={id}
                value={typeof current === 'string' && current !== '' ? current : undefined}
                options={resolveOptions(source)}
                clearable={!required}
                invalid={Boolean(error)}
                ariaLabel={typeof label === 'string' ? label : undefined}
                onChange={(next) => onChange(childPath, next)}
              />
            ) : source?.source === 'plugins' && resolveOptions ? (
              <DynamicSelect
                id={id}
                value={typeof current === 'string' && current !== '' ? current : undefined}
                options={resolveOptions(source)}
                clearable={!required}
                invalid={Boolean(error)}
                onChange={(next) => onChange(childPath, next)}
              />
            ) : (
              <PrimitiveControl
                id={id}
                schema={child}
                value={current}
                secret={isSecret}
                invalid={Boolean(error)}
                onChange={(next) => onChange(childPath, next)}
              />
            )}
          </Field>
        )
      })}
    </>
  )
}

function hasRequiredField(schema: JsonSchema): boolean {
  const properties = schema.properties ?? {}
  for (const [key, child] of Object.entries(properties)) {
    if (child.const !== undefined) continue
    if (schema.required?.includes(key) && child.default === undefined) return true
    if (typeOf(child) === 'object' && !child.enum && hasRequiredField(child)) return true
  }
  return false
}

function allHaveDefaults(schema: JsonSchema): boolean {
  const entries = Object.entries(schema.properties ?? {}).filter(([, child]) => child.const === undefined)
  if (entries.length === 0) return true
  return entries.every(([, child]) => {
    if (child.default !== undefined) return true
    if (typeOf(child) === 'object' && !child.enum) return allHaveDefaults(child)
    return false
  })
}

function ObjectFieldset({
  label,
  schema,
  value,
  path,
  issues,
  resolveOptions,
  onChange,
}: {
  label: string
  schema: JsonSchema
  value: Value
  path: string[]
  issues: Issues
  resolveOptions?: SchemaOptionsResolver
  onChange: (path: string[], value: Value) => void
}) {
  const count = Object.keys(schema.properties ?? {}).length
  const prefix = `${path.join('.')}.`
  const hasIssue = Object.keys(issues).some((key) => key === path.join('.') || key.startsWith(prefix))
  const collapsible = count >= 4
  const defaultCollapsed = collapsible && !hasIssue && !hasRequiredField(schema) && allHaveDefaults(schema)
  const [open, setOpen] = useState(!defaultCollapsed)

  useEffect(() => {
    if (hasIssue) setOpen(true)
  }, [hasIssue])

  return (
    <fieldset className="rounded-xl border border-border p-4">
      <legend className="px-1 text-[12.5px] font-medium text-fg-2">
        {collapsible ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((current) => !current)}
            className="inline-flex cursor-pointer items-center gap-1.5 hover:text-fg"
          >
            <ChevronDown
              className={cn('size-3.5 transition-transform duration-150', !open && '-rotate-90')}
            />
            <span>{label}</span>
            <span className="text-[11px] font-normal text-fg-3">({count} 项)</span>
          </button>
        ) : (
          label
        )}
      </legend>
      {open ? (
        <div className="space-y-4">
          <SchemaFields
            schema={schema}
            value={value}
            path={path}
            issues={issues}
            resolveOptions={resolveOptions}
            onChange={onChange}
          />
        </div>
      ) : (
        <p className="text-[12px] text-fg-3">已折叠 {count} 项配置，点击标题展开</p>
      )}
    </fieldset>
  )
}

function DynamicSelect({
  id,
  value,
  options,
  clearable,
  invalid,
  onChange,
}: {
  id: string
  value: string | undefined
  options: SchemaOptions
  clearable: boolean
  invalid: boolean
  onChange: (value: string | undefined) => void
}) {
  const ready = options.state === 'ready'
  const choices = ready ? options.options : []
  const selected = value !== undefined && !choices.some((item) => item.value === value)
  return (
    <>
      <Select
        id={id}
        className="w-full"
        aria-invalid={invalid}
        value={value}
        disabled={!ready || (!choices.length && !(clearable && value !== undefined))}
        placeholder={
          options.state === 'loading'
            ? '正在加载插件…'
            : options.state === 'error'
              ? '无法加载插件'
              : choices.length
                ? '选择插件'
                : '没有匹配的插件'
        }
        options={[
          ...(clearable && ready ? [{ value: '', label: options.emptyLabel ?? '不选择' }] : []),
          ...(selected ? [{ value, label: ready ? `${value}（不可用）` : value, disabled: true }] : []),
          ...choices,
        ]}
        onValueChange={(next) => onChange(next === '' ? undefined : next)}
      />
      {options.state === 'error' && (
        <div className="mt-1 flex items-center gap-2 text-[12px] text-fg-3" role="status">
          无法加载插件选项
          <Button size="sm" variant="ghost" onClick={options.retry}>
            重试
          </Button>
        </div>
      )}
    </>
  )
}

function PrimitiveControl({
  id,
  schema,
  value,
  secret = false,
  invalid,
  onChange,
}: {
  id: string
  schema: JsonSchema
  value: Value
  secret?: boolean
  invalid: boolean
  onChange: (value: Value) => void
}) {
  const type = typeOf(schema)
  if (type === 'scalar') {
    const numeric = schema.anyOf?.some(
      (option) => typeOf(option) === 'number' || typeOf(option) === 'integer',
    )
    return (
      <Input
        id={id}
        value={value === undefined ? '' : String(value)}
        placeholder={defaultHint(schema)}
        aria-invalid={invalid}
        onChange={(event) => {
          const text = event.target.value.trim()
          onChange(text === '' ? undefined : numeric && /^-?\d+(?:\.\d+)?$/.test(text) ? Number(text) : text)
        }}
        className="font-mono"
      />
    )
  }
  const choices = labelledChoices(schema)
  if (choices) {
    return (
      <Select
        id={id}
        aria-invalid={invalid}
        className="w-full"
        value={value === undefined ? undefined : String(value)}
        onValueChange={(next) =>
          onChange(choices.find((option) => String(option.value) === next)?.value as Value)
        }
        options={choices.map((option) => ({ value: String(option.value), label: option.label }))}
      />
    )
  }
  if (schema.enum) {
    return (
      <Select
        id={id}
        aria-invalid={invalid}
        className="w-full"
        value={value === undefined ? undefined : String(value)}
        onValueChange={(next) => onChange(schema.enum?.find((option) => String(option) === next))}
        options={schema.enum.map((option) => ({ value: String(option), label: String(option) }))}
      />
    )
  }
  if (type === 'number' || type === 'integer') {
    return (
      <Input
        id={id}
        type="number"
        inputMode={type === 'integer' ? 'numeric' : 'decimal'}
        step={type === 'integer' ? 1 : 'any'}
        min={schema.minimum}
        max={schema.maximum}
        value={typeof value === 'number' ? value : ''}
        placeholder={defaultHint(schema)}
        aria-invalid={invalid}
        onChange={(event) => onChange(event.target.value === '' ? undefined : Number(event.target.value))}
        className="tabular"
      />
    )
  }
  if (type === 'array')
    return (
      <ListControl
        id={id}
        itemType={schema.items ? typeOf(schema.items) : 'string'}
        choices={schema.items?.enum}
        value={Array.isArray(value) ? value : []}
        onChange={onChange}
      />
    )
  const text = typeof value === 'string' ? value : ''
  // `${VAR}` references are not secrets themselves; literal secrets come back masked and are replaced wholesale.
  const masked = secret && !text.startsWith('${')
  return (
    <Input
      id={id}
      type={masked ? 'password' : 'text'}
      autoComplete={secret ? 'off' : undefined}
      value={text}
      placeholder={defaultHint(schema)}
      aria-invalid={invalid}
      onFocus={secret ? (event) => event.target.select() : undefined}
      onChange={(event) => onChange(event.target.value)}
      className={cn(secret && 'font-mono')}
    />
  )
}

function ObjectListControl({
  schema,
  value,
  path,
  issues,
  resolveOptions,
  onChange,
}: {
  schema: JsonSchema
  value: Value[]
  path: string[]
  issues: Issues
  resolveOptions?: SchemaOptionsResolver
  onChange: (path: string[], value: Value) => void
}) {
  // Items have no identity of their own; a parallel list of keys keeps animations and inputs stable on removal.
  const [keys, setKeys] = useState<string[]>(() => value.map(createUuid))
  const ids = value.map((_, index) => keys[index] ?? `item-${index}`)
  return (
    <div className="space-y-2.5">
      <AnimatePresence initial={false}>
        {value.map((item, index) => (
          <motion.div
            key={ids[index]}
            layout
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97 }}
            transition={softSpring}
            className="rounded-xl border border-border bg-surface-2/40 p-4"
          >
            <div className="mb-3 flex items-center justify-between">
              <span className="text-[12px] font-medium text-fg-3 tabular">#{index + 1}</span>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`删除第 ${index + 1} 项`}
                onClick={() => {
                  setKeys(ids.filter((_, i) => i !== index))
                  onChange(
                    path,
                    value.filter((_, i) => i !== index),
                  )
                }}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
            <div className="space-y-4">
              <SchemaFields
                schema={schema}
                value={item}
                path={[...path, String(index)]}
                issues={issues}
                resolveOptions={resolveOptions}
                onChange={onChange}
              />
            </div>
          </motion.div>
        ))}
      </AnimatePresence>
      <Button
        variant="secondary"
        size="sm"
        onClick={() => {
          setKeys([...ids, createUuid()])
          onChange(path, [...value, defaultsOf(schema)])
        }}
      >
        <Plus className="size-3.5" />
        添加一项
      </Button>
    </div>
  )
}

export function ListControl({
  id,
  itemType,
  choices,
  value,
  onChange,
}: {
  id: string
  itemType?: string
  choices?: readonly Value[]
  value: Value[]
  onChange: (value: Value) => void
}) {
  const [input, setInput] = useState('')
  const numeric = itemType === 'number' || itemType === 'integer'
  const add = () => {
    const text = input.trim()
    if (!text) return
    const item = numeric ? Number(text) : text
    if (numeric && Number.isNaN(item)) return
    // Values are kept unique, so each chip can be keyed by its value.
    if (!value.includes(item)) onChange([...value, item])
    setInput('')
  }
  return (
    <div className="rounded-[10px] border border-border bg-surface p-1.5 transition-colors focus-within:border-accent focus-within:shadow-[0_0_0_3px_var(--ring)]">
      <div className="flex flex-wrap gap-1.5">
        {choices && <ChoiceMenu id={id} choices={choices} value={value} onChange={onChange} />}
        <AnimatePresence initial={false}>
          {value.map((item, index) => (
            <motion.span
              key={String(item)}
              layout
              initial={{ opacity: 0, scale: 0.85 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.85 }}
              transition={softSpring}
              className="inline-flex min-h-7 max-w-full items-center gap-1 rounded-lg bg-surface-2 pr-1 pl-2.5 font-mono text-[12.5px] wrap-anywhere text-fg"
            >
              {String(item)}
              <button
                type="button"
                aria-label={`移除 ${String(item)}`}
                onClick={() => onChange(value.filter((_, i) => i !== index))}
                className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-fg-3 hover:bg-surface-3 hover:text-fg"
              >
                <X className="size-3" />
              </button>
            </motion.span>
          ))}
        </AnimatePresence>
        {!choices && (
          <div className="flex min-w-32 flex-1 items-center">
            <input
              id={id}
              value={input}
              inputMode={numeric ? 'numeric' : undefined}
              placeholder={value.length === 0 ? '输入后按回车添加' : ''}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  add()
                } else if (event.key === 'Backspace' && !input && value.length > 0)
                  onChange(value.slice(0, -1))
              }}
              className="h-7 flex-1 bg-transparent px-1.5 text-[13px] outline-none placeholder:text-fg-3"
            />
            <button
              type="button"
              aria-label="添加"
              onClick={add}
              className={cn(
                'flex size-7 cursor-pointer items-center justify-center rounded-md text-fg-3 hover:bg-surface-2 hover:text-fg',
                !input && 'invisible',
              )}
            >
              <Plus className="size-3.5" />
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
