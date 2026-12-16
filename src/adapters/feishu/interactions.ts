import type { InteractionCard, UiOption } from '../../core/interaction/types.ts'
import { type FeishuCard, type FeishuElement, feishu } from './cards.ts'

export function feishuInteractionCard(card: InteractionCard): FeishuCard {
  const { id, version, view } = card
  if (card.closed) return feishu.message([feishu.markdown('此交互已结束。')], view.title)
  const marker = { asabotInteractionId: id, asabotVersion: version }
  const button = (label: string, action: string, data?: unknown): FeishuElement =>
    feishu.button(label, {
      value: {
        ...marker,
        asabotAction: action,
        ...(data === undefined ? {} : { asabotData: data }),
      },
    })
  const title = view.title
  const elements: FeishuElement[] = []
  const addDescription = (description?: string) => {
    if (description) elements.push(feishu.markdown(description))
  }
  switch (view.kind) {
    case 'confirm':
      addDescription(view.prompt)
      elements.push(button('是', 'yes'), button('否', 'no'), button('取消', 'cancel'))
      break
    case 'select':
      addDescription(view.prompt)
      elements.push(...view.options.map((option) => button(option.label, 'select', option.id)))
      elements.push(button('取消', 'cancel'))
      break
    case 'multiSelect': {
      addDescription(view.prompt)
      elements.push(
        feishu.form('asabot-form', [
          feishu.select('asabot-options', view.options.map(asStringOption), {
            multiple: true,
            required: view.min > 0,
            value: { ...marker, asabotAction: 'submit' },
          }),
          feishu.submit('提交选择', 'asabot-submit', { ...marker, asabotAction: 'submit' }),
        ]),
        button('取消', 'cancel'),
      )
      break
    }
    case 'form': {
      addDescription(view.description)
      const fields = view.fields.flatMap((field): FeishuElement[] => {
        const label = feishu.markdown(field.label)
        if (field.disabled) return [label, feishu.markdown(field.displayValue ?? '—')]
        const error = field.error ? [feishu.markdown(`**${field.error}**`)] : []
        if (field.type === 'text' || field.type === 'number')
          return [
            label,
            feishu.input(field.name, {
              placeholder: field.placeholder,
              required: field.required,
              defaultValue: field.defaultValue === undefined ? undefined : String(field.defaultValue),
              multiline: field.multiline,
              value: { ...marker, asabotAction: 'submit' },
            }),
            ...error,
          ]
        const options =
          field.type === 'boolean'
            ? [
                { label: '是', value: 'true' },
                { label: '否', value: 'false' },
              ]
            : (field.options ?? []).map(asStringOption)
        const defaultOption =
          field.type === 'select'
            ? field.options?.find(
                (option) => Object.is(option.value, field.defaultValue) || option.id === field.defaultValue,
              )?.id
            : field.type === 'boolean' && field.defaultValue !== undefined
              ? String(field.defaultValue)
              : undefined
        return [
          label,
          feishu.select(field.name, options, {
            multiple: field.type === 'multiSelect',
            required: field.required,
            ...(defaultOption === undefined ? {} : { defaultValue: defaultOption }),
            value: { ...marker, asabotAction: 'submit' },
          }),
          ...error,
        ]
      })
      fields.push(feishu.submit('提交', 'asabot-submit', { ...marker, asabotAction: 'submit' }))
      fields.push(button('取消', 'cancel'))
      elements.push(feishu.form('asabot-form', fields))
      break
    }
    case 'paginate':
      addDescription(view.prompt)
      if (view.options.length === 0) elements.push(feishu.markdown('这一页没有选项。'))
      elements.push(
        ...view.options.map((option) => button(option.label, 'select', option.id)),
        ...(view.hasPrevious ? [button('上一页', 'previous')] : []),
        ...(view.hasNext ? [button('下一页', 'next')] : []),
        button('取消', 'cancel'),
      )
      break
    case 'menu':
      if (view.path.length > 0) elements.push(feishu.markdown(view.path.join(' / ')))
      elements.push(
        ...view.items.map((item) =>
          button(`${item.label}${item.children?.length ? ' ›' : ''}`, 'select', item.id),
        ),
        ...(view.path.length > 0 ? [button('返回', 'back')] : []),
        button('取消', 'cancel'),
      )
      break
    case 'poll': {
      addDescription(view.prompt)
      const counts = new Map(view.snapshot.counts.map((item) => [item.id, item.count]))
      const options = view.options.map((option) => ({
        label: `${option.label}（${counts.get(option.id) ?? 0}）`,
        value: option.id,
      }))
      elements.push(
        feishu.form('asabot-poll', [
          feishu.select('asabot-options', options, {
            multiple: view.multiple,
            required: true,
            value: { ...marker, asabotAction: 'vote' },
          }),
          feishu.submit('投票', 'asabot-vote', { ...marker, asabotAction: 'vote' }),
        ]),
        ...(view.snapshot.closed ? [] : [button('结束投票', 'close')]),
      )
      if (view.snapshot.closed) elements.push(feishu.markdown('投票已结束。'))
      break
    }
  }
  return feishu.message(elements, title)
}

function asStringOption<Value>(option: UiOption<Value>): { label: string; value: string } {
  return { label: option.label, value: option.id }
}

export function feishuInteractionInput(action: {
  value: Record<string, unknown>
  formValue?: Record<string, unknown>
}): { interactionId: string; version: number; action: string; data?: unknown } | undefined {
  const interactionId = action.value.asabotInteractionId
  const version = action.value.asabotVersion
  const name = action.value.asabotAction
  if (
    typeof interactionId !== 'string' ||
    !interactionId.startsWith('asabot-') ||
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    typeof name !== 'string'
  )
    return undefined
  const option = action.value.asabotData
  const formValue = action.formValue
  let data: unknown
  if (name === 'select') data = option
  else if (name === 'submit' && formValue && 'asabot-options' in formValue) {
    const selected = formValue['asabot-options']
    data = Array.isArray(selected) ? selected : selected === undefined ? [] : [selected]
  } else if (name === 'vote' && formValue && 'asabot-options' in formValue) {
    const selected = formValue['asabot-options']
    data = Array.isArray(selected) ? selected : selected === undefined ? [] : [selected]
  } else if (name === 'submit' && formValue) data = formValue
  return {
    interactionId,
    version,
    action: name,
    ...(data === undefined ? {} : { data }),
  }
}
