import { randomUUID } from 'node:crypto'
import type { Activity } from '../dispatch/activity.ts'
import type { Session } from '../event/types.ts'
import { abortable } from '../utils/abort.ts'
import { parseDuration } from '../utils/duration.ts'
import { choicePrompt, formFieldPrompt, menuPrompt, multiChoicePrompt, pagePrompt } from './text.ts'
import type {
  InteractionInput,
  InteractionProvider,
  InteractionRuntime,
  InteractionStart,
  InteractionView,
  SessionUi,
  UiChoiceOptions,
  UiFormField,
  UiFormFields,
  UiFormOptions,
  UiFormValue,
  UiMenuItem,
  UiMenuOptions,
  UiMultiSelectOptions,
  UiOption,
  UiOptions,
  UiPage,
  UiPaginateOptions,
  UiPollOptions,
  UiResult,
  UiTerminalStatus,
} from './types.ts'
import {
  ensureFormFields,
  ensureOptions,
  isCancelInput,
  parseBooleanInput,
  parseField,
  parseForm,
  resolveMultiple,
  resolveOption,
  uiResult,
  uiTerminal,
} from './validation.ts'

interface PromptResult<Value> {
  value?: Value
  status?: UiTerminalStatus
  session?: Session
}

type ParseResult<Value> = { valid: true; value: Value } | { valid: false; message: string }

export function createSessionUi(
  getSession: () => Session,
  runtime: InteractionRuntime,
  provider: InteractionProvider | undefined,
  owner: string,
  signal: AbortSignal,
  activity?: Activity,
): SessionUi {
  const combinedSignal = (options: UiOptions) =>
    options.signal ? AbortSignal.any([signal, options.signal]) : signal

  async function start(view: InteractionView, options: UiOptions): Promise<InteractionStart | undefined> {
    const session = getSession()
    const operationSignal = combinedSignal(options)
    operationSignal.throwIfAborted()
    return runtime.start(
      session,
      owner,
      operationSignal,
      provider,
      view,
      options,
      activity
        ? {
            onWaiting: () => activity.pause(),
            onResume: () => activity.resume(),
            whenBranchInactive: () => activity.whenBranchInactive(),
          }
        : undefined,
    )
  }

  async function promptValue<Value>(
    question: string,
    options: UiOptions,
    accepts: (value: string) => boolean,
    parse: (value: string) => ParseResult<Value>,
    retries = 2,
  ): Promise<PromptResult<Value>> {
    const session = getSession()
    const deadline = interactionDeadline(options, runtime)
    let errorText: string | undefined
    for (let attempt = 0; attempt <= retries; attempt++) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return { status: 'expired' }
      let endReason: 'expired' | 'replaced' | undefined
      const answer = await session.prompt(errorText ? `${question}\n${errorText}` : question, {
        timeout: remaining,
        signal: combinedSignal(options),
        scope: options.allowedUsers ? 'channel' : 'user',
        onEnd: (reason) => {
          endReason = reason
        },
        filter: (reply) => {
          if (options.allowedUsers && !options.allowedUsers.includes(reply.userId)) return false
          const value = reply.text.trim()
          return isCancelInput(value) || accepts(value)
        },
      })
      if (!answer) return { status: endReason ?? 'expired' }
      const value = answer.text.trim()
      if (isCancelInput(value)) return { status: 'cancelled' }
      const parsed = parse(value)
      if (parsed.valid) return { value: parsed.value, session: answer }
      errorText = parsed.message
    }
    return { status: 'invalid' }
  }

  const output: SessionUi = {
    async confirm(options) {
      const session = getSession()
      const interactionId = randomUUID()
      const view: InteractionView = {
        kind: 'confirm',
        title: options.title,
        ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
      }
      const native = await start(view, options)
      if (native) {
        try {
          const input = await native.next()
          if (typeof input === 'string') return uiTerminal(native.interactionId, input)
          if (input.action === 'cancel') return uiTerminal(native.interactionId, 'cancelled')
          if (input.action === 'yes') return nativeResult(input, true)
          if (input.action === 'no') return nativeResult(input, false)
          return uiTerminal(native.interactionId, 'invalid')
        } finally {
          native.close()
        }
      }
      const result = await promptValue<boolean>(
        [options.title, ...(options.prompt ? [options.prompt] : []), '回复“是”或“否”，也可发送“取消”。'].join(
          '\n',
        ),
        options,
        (value) => parseBooleanInput(value) !== undefined,
        (value) => {
          const parsed = parseBooleanInput(value)
          return parsed === undefined
            ? { valid: false, message: '请回复“是”或“否”' }
            : { valid: true, value: parsed }
        },
      )
      return result.status
        ? uiTerminal(interactionId, result.status)
        : uiResult(result.session ?? session, interactionId, result.value as boolean)
    },

    async select<Value>(options: UiChoiceOptions<Value>) {
      const session = getSession()
      ensureOptions(options.options)
      const interactionId = randomUUID()
      const view: InteractionView = {
        kind: 'select',
        title: options.title,
        ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
        options: options.options,
      }
      const native = await start(view, options)
      if (native) {
        try {
          const input = await native.next()
          if (typeof input === 'string') return uiTerminal(native.interactionId, input)
          if (input.action === 'cancel') return uiTerminal(native.interactionId, 'cancelled')
          const selected =
            input.action === 'select' ? options.options.find((item) => item.id === input.data) : undefined
          return selected ? nativeResult(input, selected.value) : uiTerminal(native.interactionId, 'invalid')
        } finally {
          native.close()
        }
      }
      const question = choicePrompt(options.title, options.prompt, options.options)
      const result = await promptValue(
        question,
        options,
        (value) =>
          /^\d+$/.test(value) || options.options.some((item) => item.id === value || item.label === value),
        (value) => {
          const option = resolveOption(value, options.options)
          return option
            ? { valid: true, value: option.value }
            : { valid: false, message: '请选择列表中的一个选项' }
        },
      )
      return result.status
        ? uiTerminal(interactionId, result.status)
        : uiResult(result.session ?? session, interactionId, result.value as Value)
    },

    async multiSelect<Value>(options: UiMultiSelectOptions<Value>) {
      const session = getSession()
      ensureOptions(options.options)
      const min = options.min ?? 1
      const max = options.max ?? options.options.length
      if (
        !Number.isInteger(min) ||
        !Number.isInteger(max) ||
        min < 0 ||
        max < min ||
        max > options.options.length
      )
        throw new RangeError('multiSelect 的 min/max 超出选项范围')
      const interactionId = randomUUID()
      const view: InteractionView = {
        kind: 'multiSelect',
        title: options.title,
        ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
        options: options.options,
        min,
        max,
      }
      const native = await start(view, options)
      if (native) {
        try {
          const input = await native.next()
          if (typeof input === 'string') return uiTerminal(native.interactionId, input)
          if (input.action === 'cancel') return uiTerminal(native.interactionId, 'cancelled')
          const ids = input.action === 'submit' && Array.isArray(input.data) ? input.data.map(String) : []
          const selected = ids.map((id) => options.options.find((item) => item.id === id))
          if (
            selected.some((item) => item === undefined) ||
            new Set(ids).size !== ids.length ||
            selected.length < min ||
            selected.length > max
          )
            return uiTerminal(native.interactionId, 'invalid')
          return nativeResult(
            input,
            selected.map((item) => (item as UiOption<Value>).value),
          )
        } finally {
          native.close()
        }
      }
      const question = multiChoicePrompt(options.title, options.prompt, options.options, min, max)
      const result = await promptValue<readonly Value[]>(
        question,
        options,
        (value) =>
          /^[\d\s,，、]+$/.test(value) ||
          options.options.some((option) => option.label === value || option.id === value) ||
          /[,，、]/.test(value),
        (value) => {
          const selected = resolveMultiple(value, options.options)
          if (!selected) return { valid: false, message: '请用编号选择有效选项，且不要重复' }
          if (selected.length < min) return { valid: false, message: `至少选择 ${min} 项` }
          if (selected.length > max) return { valid: false, message: `最多选择 ${max} 项` }
          return { valid: true, value: selected.map((item) => item.value) }
        },
      )
      return result.status
        ? uiTerminal(interactionId, result.status)
        : uiResult(result.session ?? session, interactionId, result.value as readonly Value[])
    },

    async form<Fields extends UiFormFields>(options: UiFormOptions<Fields>) {
      const session = getSession()
      const names = Object.keys(options.fields)
      ensureFormFields(options.fields, options.retries ?? 2)
      const interactionId = randomUUID()
      const nativeView: Extract<InteractionView, { kind: 'form' }> = {
        kind: 'form',
        title: options.title,
        ...(options.description === undefined ? {} : { description: options.description }),
        fields: Object.entries(options.fields).map(([name, field]) => formFieldView(name, field)),
      }
      const native = await start(nativeView, options)
      if (native) {
        let retries = options.retries ?? 2
        const submittedFields: Record<string, unknown> = Object.create(null)
        let editable = names
        try {
          while (true) {
            const input = await native.next()
            if (typeof input === 'string') return uiTerminal(native.interactionId, input)
            if (input.action === 'cancel') return uiTerminal(native.interactionId, 'cancelled')
            if (
              input.action !== 'submit' ||
              input.data === null ||
              typeof input.data !== 'object' ||
              Array.isArray(input.data)
            )
              return uiTerminal(native.interactionId, 'invalid')
            const entries = new Map(Object.entries(input.data))
            for (const name of editable) submittedFields[name] = entries.get(name)
            let parsed: Awaited<ReturnType<typeof parseForm<Fields>>>
            try {
              parsed = await abortable(parseForm(options.fields, submittedFields), native.signal)
            } catch (error) {
              const status = native.status()
              if (status) return uiTerminal(native.interactionId, status)
              throw error
            }
            const ended = native.status()
            if (ended) return uiTerminal(native.interactionId, ended)
            if (parsed.value) return nativeResult(input, parsed.value)
            editable = Object.keys(parsed.errors ?? {})
            if (retries-- <= 0) return uiTerminal(native.interactionId, 'invalid')
            const fields = nativeView.fields.map((field) => {
              const error = parsed.errors?.[field.name]
              const value = parsed.partial[field.name]
              return error
                ? { ...field, error }
                : { ...field, disabled: true, displayValue: displayFormValue(field, value) }
            })
            const status = await updateNative(native, { ...nativeView, fields })
            if (status) return uiTerminal(native.interactionId, status)
          }
        } finally {
          native.close()
        }
      }
      return runTextForm(session, runtime, options, names, interactionId, combinedSignal)
    },

    async paginate<Value, Cursor>(options: UiPaginateOptions<Value, Cursor>) {
      const session = getSession()
      const interactionId = randomUUID()
      const operationSignal = combinedSignal(options)
      const deadline = interactionDeadline(options, runtime)
      const history: (Cursor | undefined)[] = [undefined]
      let pageIndex = 0
      const initialPage = await loadPage(options, history[pageIndex], operationSignal, deadline)
      if (!initialPage) return uiTerminal(interactionId, 'expired')
      let page: UiPage<Value, Cursor> = initialPage
      let view: Extract<InteractionView, { kind: 'paginate' }> = {
        kind: 'paginate',
        title: options.title,
        ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
        options: page.items,
        hasPrevious: false,
        hasNext: page.nextCursor !== undefined,
        page: 1,
      }
      const native = await start(view, {
        ...options,
        signal: operationSignal,
        timeout: Math.max(1, deadline - Date.now()),
      })
      if (native) {
        try {
          while (true) {
            const input = await native.next()
            if (typeof input === 'string') return uiTerminal(native.interactionId, input)
            if (input.action === 'cancel') return uiTerminal(native.interactionId, 'cancelled')
            if (input.action === 'select') {
              const item = page.items.find((option) => option.id === input.data)
              if (item) return nativeResult(input, item.value)
              return uiTerminal(native.interactionId, 'invalid')
            }
            if (input.action !== 'next' && input.action !== 'previous') continue
            if (input.action === 'next' && page.nextCursor === undefined) continue
            if (input.action === 'previous' && pageIndex === 0) continue
            const next = input.action === 'next' ? page.nextCursor : history[pageIndex - 1]
            operationSignal.throwIfAborted()
            if (Date.now() >= deadline) return uiTerminal(native.interactionId, 'expired')
            if (input.action === 'next') {
              history.length = pageIndex + 1
              if (history.some((cursor) => Object.is(cursor, next))) throw new Error('分页来源返回了重复游标')
              history.push(next as Cursor)
              pageIndex++
            } else pageIndex--
            try {
              const nextPage = await loadPage(options, next as Cursor, native.signal, deadline)
              if (!nextPage) return uiTerminal(native.interactionId, 'expired')
              page = nextPage
            } catch (error) {
              const status = native.status()
              if (status) return uiTerminal(native.interactionId, status)
              throw error
            }
            view = {
              ...view,
              options: page.items,
              hasPrevious: pageIndex > 0,
              hasNext: page.nextCursor !== undefined,
              page: pageIndex + 1,
            }
            const status = await updateNative(native, view)
            if (status) return uiTerminal(native.interactionId, status)
          }
        } finally {
          native.close()
        }
      }
      while (true) {
        if (Date.now() >= deadline) return uiTerminal(interactionId, 'expired')
        const question = pagePrompt(
          options.title,
          options.prompt,
          page.items,
          pageIndex + 1,
          pageIndex > 0,
          page.nextCursor !== undefined,
        )
        const remaining = Math.max(1, deadline - Date.now())
        let action: 'select' | 'next' | 'previous' | undefined
        let selectedValue: Value | undefined
        let selected = false
        let userCancelled = false
        let endReason: 'expired' | 'replaced' | undefined
        const answer = await session.prompt(question, {
          timeout: remaining,
          signal: operationSignal,
          scope: options.allowedUsers ? 'channel' : 'user',
          onEnd: (reason) => {
            endReason = reason
          },
          filter: (reply) => {
            if (options.allowedUsers && !options.allowedUsers.includes(reply.userId)) return false
            const value = reply.text.trim()
            if (isCancelInput(value)) {
              userCancelled = true
              return true
            }
            return (
              /^\d+$/.test(value) ||
              /^(?:n|next|p|prev|previous)$/i.test(value) ||
              page.items.some((option) => option.id === value || option.label === value)
            )
          },
          validate: (reply) => {
            if (userCancelled) return true
            const value = reply.text.trim()
            if (/^(?:n|next)$/i.test(value)) {
              if (page.nextCursor === undefined) return '已经是最后一页'
              action = 'next'
              return true
            }
            if (/^(?:p|prev|previous)$/i.test(value)) {
              if (pageIndex === 0) return '已经是第一页'
              action = 'previous'
              return true
            }
            const item = resolveOption(value, page.items)
            if (!item) return '请选择当前页中的有效编号'
            selected = true
            selectedValue = item.value
            action = 'select'
            return true
          },
        })
        if (userCancelled) return uiTerminal(interactionId, 'cancelled')
        if (!answer) return uiTerminal(interactionId, endReason ?? 'invalid')
        if (selected) return uiResult(answer, interactionId, selectedValue as Value)
        if (action === 'next' && page.nextCursor !== undefined) {
          history.length = pageIndex + 1
          if (history.some((cursor) => Object.is(cursor, page.nextCursor)))
            throw new Error('分页来源返回了重复游标')
          history.push(page.nextCursor)
          pageIndex++
          const nextPage = await loadPage(options, page.nextCursor, operationSignal, deadline)
          if (!nextPage) return uiTerminal(interactionId, 'expired')
          page = nextPage
        } else if (action === 'previous' && pageIndex > 0) {
          pageIndex--
          const previousPage = await loadPage(options, history[pageIndex], operationSignal, deadline)
          if (!previousPage) return uiTerminal(interactionId, 'expired')
          page = previousPage
        }
      }
    },

    async carousel<Value>(options: UiChoiceOptions<Value>) {
      ensureOptions(options.options)
      const pages: UiOption<Value>[][] = options.options.map((item) => [item])
      const pageOptions: UiPaginateOptions<Value, number> = {
        ...options,
        load: async (cursor) => {
          const current = cursor ?? 0
          return {
            items: pages[current] ?? [],
            ...(current < pages.length - 1 ? { nextCursor: current + 1 } : {}),
          }
        },
      }
      return output.paginate(pageOptions)
    },

    async menu<Value>(options: UiMenuOptions<Value>) {
      const session = getSession()
      const interactionId = randomUUID()
      const operationSignal = combinedSignal(options)
      const path: string[] = []
      const stack: (readonly UiMenuItem<Value>[])[] = []
      const deadline = interactionDeadline(options, runtime)
      ensureOptions(options.items)
      let items: readonly UiMenuItem<Value>[] = options.items
      const native = await start({ kind: 'menu', title: options.title, path, items }, options)
      if (native) {
        try {
          while (true) {
            const input = await native.next()
            if (typeof input === 'string') return uiTerminal(native.interactionId, input)
            if (input.action === 'cancel') return uiTerminal(native.interactionId, 'cancelled')
            if (input.action === 'back') {
              const previous = path.pop()
              if (previous === undefined) continue
              items = stack.pop() ?? options.items
              const status = await updateNative(native, {
                kind: 'menu',
                title: options.title,
                path: [...path],
                items,
              })
              if (status) return uiTerminal(native.interactionId, status)
              continue
            }
            if (input.action !== 'select') continue
            const item = items.find((candidate) => candidate.id === input.data)
            if (!item) return uiTerminal(native.interactionId, 'invalid')
            if (item.children?.length) {
              stack.push(items)
              path.push(item.label)
              items = item.children
              const status = await updateNative(native, {
                kind: 'menu',
                title: options.title,
                path: [...path],
                items,
              })
              if (status) return uiTerminal(native.interactionId, status)
              continue
            }
            return nativeResult(input, { value: item.value as Value, path: [...path, item.label] })
          }
        } finally {
          native.close()
        }
      }
      while (true) {
        if (Date.now() >= deadline) return uiTerminal(interactionId, 'expired')
        const result = await promptValue<UiMenuItem<Value> | null>(
          menuPrompt(options.title, path, items),
          { ...options, signal: operationSignal, timeout: Math.max(1, deadline - Date.now()) },
          (value) =>
            /^\d+$/.test(value) ||
            (path.length > 0 && /^(?:p|back)$/i.test(value)) ||
            items.some((item) => item.id === value || item.label === value),
          (value) => {
            if (path.length && /^(?:p|back)$/i.test(value)) return { valid: true, value: null }
            const selectedItem = resolveMenuItem(value, items)
            return selectedItem
              ? { valid: true, value: selectedItem }
              : { valid: false, message: '请选择列表中的编号' }
          },
        )
        if (result.status) return uiTerminal(interactionId, result.status)
        const item = result.value
        if (!item) {
          path.pop()
          items = stack.pop() ?? options.items
          continue
        }
        if (item.children?.length) {
          stack.push(items)
          path.push(item.label)
          items = item.children
          continue
        }
        return uiResult(result.session ?? session, interactionId, {
          value: item.value as Value,
          path: [...path, item.label],
        })
      }
    },

    poll<Value>(options: UiPollOptions<Value>) {
      const session = getSession()
      ensureOptions(options.options)
      return runtime.poll(session, owner, combinedSignal(options), provider, options)
    },
  }

  return output
}

function displayFormValue(
  field: { type: string; options?: readonly UiOption<unknown>[] },
  value: unknown,
): string {
  if (value === undefined) return '—'
  const label = (item: unknown) =>
    field.options?.find((option) => Object.is(option.value, item))?.label ?? '—'
  if (field.type === 'select') return label(value)
  if (field.type === 'multiSelect' && Array.isArray(value)) return value.map(label).join('、') || '—'
  return typeof value === 'boolean' ? (value ? '是' : '否') : String(value)
}

async function runTextForm<Fields extends UiFormFields>(
  session: Session,
  runtime: InteractionRuntime,
  options: UiFormOptions<Fields>,
  names: string[],
  interactionId: string,
  signalFor: (options: UiOptions) => AbortSignal,
): Promise<UiResult<UiFormValue<Fields>>> {
  const values: Record<string, unknown> = {}
  let index = 0
  let editing = false
  let retries = options.retries ?? 2
  let error: string | undefined
  let respondent = options.allowedUsers ? undefined : session.userId
  const endAt = interactionDeadline(options, runtime)
  const parent = signalFor(options)
  const timeout = AbortSignal.timeout(Math.max(1, endAt - Date.now()))
  const signal = AbortSignal.any([parent, timeout])
  try {
    while (true) {
      parent.throwIfAborted()
      if (Date.now() >= endAt) return uiTerminal(interactionId, 'expired')
      const name = names[index]
      const field = name === undefined ? undefined : options.fields[name]
      const skippable = field && (!field.required || field.defaultValue !== undefined)
      const prompt =
        field && name
          ? [
              formFieldPrompt(name, field, error),
              skippable ? '可回复“跳过”。' : '',
              index ? '回复“上一项”返回。' : '',
            ]
          : [
              ...Object.entries(options.fields).map(
                ([key, item], number) =>
                  `${number + 1}. ${item.label}：${displayFormValue(item, values[key])}`,
              ),
              '回复“确认”提交，回复“修改 编号”返回对应字段，或发送“取消”。',
            ]
      const remaining = Math.max(1, endAt - Date.now())
      let endReason: 'expired' | 'replaced' | undefined
      const answer = await session.prompt(
        [options.title, options.description, ...prompt].filter(Boolean).join('\n'),
        {
          timeout: remaining,
          signal,
          scope: options.allowedUsers ? 'channel' : 'user',
          onEnd: (reason) => {
            endReason = reason
          },
          filter: (reply) => {
            if (options.allowedUsers && !options.allowedUsers.includes(reply.userId)) return false
            if (respondent && respondent !== reply.userId) return false
            const value = reply.text.trim()
            if (isCancelInput(value) || (index > 0 && /^(?:上一项|p|back)$/i.test(value))) return true
            if (!field) return parseBooleanInput(value) === true || /^修改\s*\d+$/.test(value)
            return (skippable && value === '跳过') || acceptsField(field, value)
          },
        },
      )
      if (!answer) return uiTerminal(interactionId, endReason ?? 'invalid')
      respondent ??= answer.userId
      const text = answer.text.trim()
      if (isCancelInput(text)) return uiTerminal(interactionId, 'cancelled')
      error = undefined
      if (index > 0 && /^(?:上一项|p|back)$/i.test(text)) {
        editing = index === names.length
        index--
        continue
      }
      if (!field || !name) {
        if (parseBooleanInput(text) === true)
          return uiResult(answer, interactionId, values as UiFormValue<Fields>)
        const number = Number(text.slice(2))
        if (number >= 1 && number <= names.length) {
          index = number - 1
          editing = true
        }
        continue
      }
      const parsed = await abortable(
        parseField(field, skippable && text === '跳过' ? undefined : answer.text),
        signal,
      )
      if (!parsed.valid) {
        if (retries-- <= 0) return uiTerminal(interactionId, 'invalid')
        error = parsed.message
        continue
      }
      values[name] = parsed.value
      index = editing ? names.length : index + 1
      editing = false
    }
  } catch (cause) {
    if (timeout.aborted && !parent.aborted) return uiTerminal(interactionId, 'expired')
    throw cause
  }
}

async function loadPage<Value, Cursor>(
  options: UiPaginateOptions<Value, Cursor>,
  cursor: Cursor | undefined,
  signal: AbortSignal,
  deadline: number,
) {
  signal.throwIfAborted()
  if (Date.now() >= deadline) return undefined
  const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()))
  const pageSignal = AbortSignal.any([signal, timeout])
  try {
    const page = await abortable(options.load(cursor, pageSignal), pageSignal)
    if (page.items.length > 0) ensureOptions(page.items)
    pageSignal.throwIfAborted()
    return page
  } catch (error) {
    if (!signal.aborted && Date.now() >= deadline) return undefined
    throw error
  }
}

async function updateNative(
  native: InteractionStart,
  view: InteractionView,
): Promise<UiTerminalStatus | undefined> {
  try {
    await abortable(native.update(view), native.signal)
    return undefined
  } catch (error) {
    const status = native.status()
    if (status) return status
    throw error
  }
}

function interactionDeadline(options: UiOptions, runtime?: InteractionRuntime): number {
  const duration = options.timeout === undefined ? runtime?.defaultTimeout : parseDuration(options.timeout)
  const limit = runtime?.maxTimeout
  const timeout = duration === undefined ? Number.POSITIVE_INFINITY : Math.min(duration, limit ?? duration)
  return Date.now() + timeout
}

function nativeResult<Value>(input: InteractionInput, value: Value): UiResult<Value> {
  return {
    status: 'submitted',
    value,
    actor: input.actor,
    interactionId: input.interactionId,
  }
}

function acceptsField<Value>(field: UiFormField<Value>, value: string): boolean {
  if (isCancelInput(value)) return true
  if (field.type === 'text') return !value.startsWith('/') || value.startsWith('//')
  if (field.type === 'number') return /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(value)
  if (field.type === 'boolean') return parseBooleanInput(value) !== undefined
  if (field.type === 'select')
    return (
      /^\d+$/.test(value) || field.options.some((option) => option.id === value || option.label === value)
    )
  return /^[\d\s,，、]+$/.test(value)
}

function formFieldView(
  name: string,
  field: UiFormFields[string],
): Extract<InteractionView, { kind: 'form' }>['fields'][number] {
  return {
    name,
    label: field.label,
    type: field.type,
    required: field.required ?? false,
    ...(field.defaultValue === undefined ? {} : { defaultValue: field.defaultValue }),
    ...(field.type === 'text' || field.type === 'number'
      ? field.placeholder === undefined
        ? {}
        : { placeholder: field.placeholder }
      : {}),
    ...(field.type === 'text' && field.multiline ? { multiline: true } : {}),
    ...(field.type === 'number'
      ? {
          ...(field.min === undefined ? {} : { min: field.min }),
          ...(field.max === undefined ? {} : { max: field.max }),
        }
      : {}),
    ...(field.type === 'select' || field.type === 'multiSelect' ? { options: field.options } : {}),
  }
}

function resolveMenuItem<Value>(
  value: string,
  items: readonly UiMenuItem<Value>[],
): UiMenuItem<Value> | undefined {
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return items[Number(trimmed) - 1]
  const matches = items.filter((item) => item.id === trimmed || item.label === trimmed)
  return matches.length === 1 ? matches[0] : undefined
}
