import type { Session } from '../event/types.ts'
import type { UiFormField, UiFormFields, UiFormValue, UiOption, UiResult, UiTerminalStatus } from './types.ts'

const cancelWords = /^(?:取消|退出|cancel)$/i
const yesWords = new Set(['是', '是的', '好', '好的', '确认', '确定', 'y', 'yes', 'ok', 'true'])
const noWords = new Set(['否', '不', '不要', '不是', 'n', 'no', 'false'])

export function isCancelInput(value: string): boolean {
  return cancelWords.test(value.trim())
}

export function parseBooleanInput(value: string): boolean | undefined {
  const normalized = value.trim().toLowerCase()
  if (yesWords.has(normalized)) return true
  if (noWords.has(normalized)) return false
  return undefined
}

export function ensureOptions<Value>(options: readonly UiOption<Value>[]): void {
  if (options.length === 0) throw new RangeError('交互选项不能为空')
  const ids = new Set<string>()
  for (const option of options) {
    if (!option.id.trim() || !option.label.trim()) throw new TypeError('交互选项需要非空 id 和 label')
    if (ids.has(option.id)) throw new TypeError(`交互选项 id 重复：${option.id}`)
    ids.add(option.id)
  }
}

export function ensureFormFields(fields: UiFormFields, retries: number): void {
  if (!Number.isInteger(retries) || retries < 0) throw new RangeError('表单 retries 必须是非负整数')
  if (Object.keys(fields).length === 0) throw new RangeError('表单至少需要一个字段')
  for (const [name, field] of Object.entries(fields)) {
    if (!name.trim() || !field.label.trim()) throw new TypeError('表单字段需要非空名称和标签')
    if (field.type === 'select' || field.type === 'multiSelect') ensureOptions(field.options)
    if (
      field.type === 'number' &&
      ((field.min !== undefined && !Number.isFinite(field.min)) ||
        (field.max !== undefined && !Number.isFinite(field.max)))
    )
      throw new RangeError(`${field.label}的数字范围必须是有限值`)
    if (
      field.type === 'number' &&
      field.min !== undefined &&
      field.max !== undefined &&
      field.min > field.max
    )
      throw new RangeError(`${field.label}的最小值不能大于最大值`)
    if (field.type === 'multiSelect') {
      const min = field.min ?? 0
      const max = field.max ?? field.options.length
      if (
        !Number.isInteger(min) ||
        !Number.isInteger(max) ||
        min < 0 ||
        max < min ||
        max > field.options.length
      )
        throw new RangeError(`${field.label}的 min/max 超出选项范围`)
    }
  }
}

export function resolveOption<Value>(
  value: string,
  options: readonly UiOption<Value>[],
): UiOption<Value> | undefined {
  const trimmed = value.trim()
  const byIndex = /^\d+$/.test(trimmed) ? options[Number(trimmed) - 1] : undefined
  if (byIndex) return byIndex
  return options.find((option) => option.id === trimmed) ?? uniqueLabel(options, trimmed)
}

export function resolveMultiple<Value>(
  value: string,
  options: readonly UiOption<Value>[],
): UiOption<Value>[] | undefined {
  if (value.trim() === '0') return []
  const tokens = value
    .trim()
    .split(/[\s,，、]+/)
    .filter(Boolean)
  if (tokens.length === 0) return undefined
  const resolved = tokens.map((token) => resolveOption(token, options))
  if (resolved.some((option) => option === undefined)) return undefined
  const selected = resolved as UiOption<Value>[]
  if (new Set(selected.map((option) => option.id)).size !== selected.length) return undefined
  return selected
}

export function uiResult<Value>(
  session: Session,
  interactionId: string,
  value: Value,
): Extract<UiResult<Value>, { status: 'submitted' }> {
  return {
    status: 'submitted',
    value: value as Value,
    actor: { platform: session.platform, selfId: session.selfId, userId: session.userId },
    interactionId,
  }
}

export function uiTerminal<Value>(
  interactionId: string,
  status: UiTerminalStatus,
): Extract<UiResult<Value>, { status: UiTerminalStatus }> {
  return { status, interactionId }
}

export async function parseForm<Fields extends UiFormFields>(
  fields: Fields,
  input: Record<string, unknown>,
): Promise<{
  value?: UiFormValue<Fields>
  errors?: Record<string, string>
  partial: Record<string, unknown>
}> {
  if (Array.isArray(input)) return { errors: { '': '表单数据格式无效' }, partial: {} }
  const value: Record<string, unknown> = {}
  const errors: Record<string, string> = {}
  for (const [name, field] of Object.entries(fields)) {
    const parsed = await parseField(field, input[name], true)
    if (!parsed.valid) errors[name] = parsed.message
    value[name] = parsed.valid ? parsed.value : input[name]
  }
  return Object.keys(errors).length > 0
    ? { errors, partial: value }
    : { value: value as UiFormValue<Fields>, partial: value }
}

export async function parseField(
  field: UiFormField,
  input: unknown,
  native = false,
): Promise<{ valid: true; value: unknown } | { valid: false; message: string }> {
  if (input != null && typeof input === 'object' && !(Array.isArray(input) && field.type === 'multiSelect'))
    return { valid: false, message: `${field.label}格式无效` }
  const raw = input === undefined || input === null ? '' : String(input).trim()
  if (raw === '' && field.defaultValue !== undefined) {
    const error = await validateField(field, field.defaultValue)
    return error ? { valid: false, message: error } : { valid: true, value: field.defaultValue }
  }
  if (raw === '' && (field.required || (field.type === 'multiSelect' && (field.min ?? 0) > 0)))
    return { valid: false, message: `${field.label}为必填项` }
  if (raw === '')
    return { valid: true, value: field.type === 'multiSelect' && (field.min ?? 0) === 0 ? [] : undefined }

  let value: unknown
  if (field.type === 'text') {
    const text = input === undefined || input === null ? '' : String(input)
    value = text.startsWith('//') ? text.slice(1) : text
  } else if (field.type === 'number') {
    const number = typeof input === 'number' ? input : Number(raw)
    if (!Number.isFinite(number)) return { valid: false, message: `${field.label}需要填写数字` }
    if (field.min !== undefined && number < field.min)
      return { valid: false, message: `${field.label}不能小于 ${field.min}` }
    if (field.max !== undefined && number > field.max)
      return { valid: false, message: `${field.label}不能大于 ${field.max}` }
    value = number
  } else if (field.type === 'boolean') {
    if (typeof input === 'boolean') value = input
    else {
      const boolean = parseBooleanInput(raw)
      if (boolean === undefined) return { valid: false, message: `${field.label}请回答是或否` }
      value = boolean
    }
  } else if (field.type === 'select') {
    if (typeof input !== 'string') return { valid: false, message: `${field.label}的选项无效` }
    const option = native
      ? field.options.find((item) => item.id === input)
      : resolveOption(input, field.options)
    if (!option) return { valid: false, message: `${field.label}请选择列表中的一个选项` }
    value = option.value
  } else {
    const tokens = Array.isArray(input) ? input.map(String) : raw.split(/[\s,，、]+/).filter(Boolean)
    const selected: UiOption<unknown>[] = []
    for (const token of tokens) {
      const option = native
        ? field.options.find((item) => item.id === token)
        : resolveOption(token, field.options)
      if (!option) return { valid: false, message: `${field.label}包含无效选项` }
      if (selected.some((item) => item.id === option.id))
        return { valid: false, message: `${field.label}不能重复选择同一选项` }
      selected.push(option)
    }
    if (field.min !== undefined && selected.length < field.min)
      return { valid: false, message: `${field.label}至少选择 ${field.min} 项` }
    if (field.max !== undefined && selected.length > field.max)
      return { valid: false, message: `${field.label}最多选择 ${field.max} 项` }
    value = selected.map((option) => option.value)
  }

  const error = await validateField(field, value)
  return error ? { valid: false, message: error } : { valid: true, value }
}

async function validateField(field: UiFormField, value: unknown): Promise<string | undefined> {
  if (!field.validate) return undefined
  let result: true | string
  if (field.type === 'text') result = await field.validate(value as string)
  else if (field.type === 'number') result = await field.validate(value as number)
  else if (field.type === 'boolean') result = await field.validate(value as boolean)
  else if (field.type === 'select') result = await field.validate(value)
  else result = await field.validate(value as readonly unknown[])
  return result === true ? undefined : result
}

function uniqueLabel<Value>(options: readonly UiOption<Value>[], label: string): UiOption<Value> | undefined {
  const matches = options.filter((option) => option.label === label)
  return matches.length === 1 ? matches[0] : undefined
}
