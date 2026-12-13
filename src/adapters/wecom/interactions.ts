import type { InteractionCard, InteractionView } from '../../core/interaction/types.ts'
import type { WecomTemplateCard } from './cards.ts'

export function canPresentWecomInteraction(view: InteractionView): boolean {
  if (view.kind === 'confirm') return true
  if (view.kind === 'select') return view.options.length <= 5 && supportedOptions(view.options)
  if (view.kind === 'menu')
    return view.items.length + Number(view.path.length > 0) + 1 <= 6 && supportedOptions(view.items)
  if (view.kind === 'paginate')
    return (
      view.options.length + Number(view.hasPrevious) + Number(view.hasNext) + 1 <= 6 &&
      supportedOptions(view.options)
    )
  if (view.kind === 'multiSelect' || view.kind === 'poll')
    return view.options.length <= 20 && supportedOptions(view.options)
  if (view.kind === 'form')
    return (
      view.fields.length <= 3 &&
      view.fields.every((field) => field.type === 'select' || field.type === 'boolean') &&
      view.fields.every((field) => (field.options?.length ?? 2) <= 10)
    )
  return false
}

export function wecomInteractionCard(card: InteractionCard): WecomTemplateCard {
  const { id, version, view } = card
  if (card.closed)
    return {
      card_type: 'text_notice',
      task_id: id,
      main_title: { title: view.title, desc: '此交互已结束。' },
    }
  const key = (action: string, data?: string) =>
    `asabot|${version}|${action}${data === undefined ? '' : `|${Buffer.from(data).toString('base64url')}`}`
  const main_title = {
    title: view.title,
    ...(view.kind === 'confirm' ||
    view.kind === 'select' ||
    view.kind === 'multiSelect' ||
    view.kind === 'paginate'
      ? view.prompt && { desc: view.prompt }
      : view.kind === 'form'
        ? view.description && { desc: view.description }
        : view.kind === 'poll'
          ? view.prompt && { desc: view.prompt }
          : {}),
  }
  if (view.kind === 'confirm')
    return {
      card_type: 'button_interaction',
      task_id: id,
      main_title,
      button_list: [
        { text: '是', key: key('yes'), style: 1 },
        { text: '否', key: key('no') },
        { text: '取消', key: key('cancel') },
      ],
    }
  if (view.kind === 'select' || view.kind === 'menu' || view.kind === 'paginate') {
    const options = view.kind === 'menu' ? view.items : view.options
    const buttons = options.map((option) => ({
      text: option.label,
      key: key('select', option.id),
    }))
    if (view.kind === 'paginate' && view.hasPrevious) buttons.push({ text: '上一页', key: key('previous') })
    if (view.kind === 'paginate' && view.hasNext) buttons.push({ text: '下一页', key: key('next') })
    if (view.kind === 'menu' && view.path.length) buttons.push({ text: '返回', key: key('back') })
    buttons.push({ text: '取消', key: key('cancel') })
    return {
      card_type: 'button_interaction',
      task_id: id,
      main_title,
      ...(view.kind === 'menu' && view.path.length ? { sub_title_text: view.path.join(' / ') } : {}),
      button_list: buttons,
    }
  }
  if (view.kind === 'multiSelect')
    return {
      card_type: 'vote_interaction',
      task_id: id,
      main_title,
      checkbox: {
        question_key: 'asabot-options',
        mode: 1,
        option_list: view.options.map((option) => ({ id: option.id, text: option.label })),
      },
      submit_button: { text: '提交选择', key: key('submit') },
    }
  if (view.kind === 'poll') {
    const counts = new Map(view.snapshot.counts.map((item) => [item.id, item.count]))
    return {
      card_type: 'vote_interaction',
      task_id: id,
      main_title,
      checkbox: {
        question_key: 'asabot-options',
        mode: view.multiple ? 1 : 0,
        option_list: view.options.map((option) => ({
          id: option.id,
          text: `${option.label}（${counts.get(option.id) ?? 0}）`,
        })),
      },
      ...(view.snapshot.closed ? {} : { submit_button: { text: '投票', key: key('vote') } }),
      ...(view.snapshot.closed ? { sub_title_text: '投票已结束' } : {}),
    }
  }
  if (view.kind === 'form') {
    const summary = view.fields
      .flatMap((field) =>
        field.disabled ? [`${field.label}：${field.displayValue}`] : field.error ? [field.error] : [],
      )
      .join('\n')
    const select_list = view.fields
      .filter((field) => !field.disabled)
      .map((field) => ({
        question_key: field.name,
        title: field.label,
        option_list:
          field.type === 'boolean'
            ? [
                { id: 'true', text: '是' },
                { id: 'false', text: '否' },
              ]
            : (field.options ?? []).map((option) => ({ id: option.id, text: option.label })),
        ...((field.type === 'select' || field.type === 'boolean') && field.defaultValue !== undefined
          ? {
              selected_id:
                field.type === 'boolean'
                  ? String(field.defaultValue)
                  : field.options?.find((option) => Object.is(option.value, field.defaultValue))?.id,
            }
          : {}),
      }))
    return {
      card_type: 'multiple_interaction',
      task_id: id,
      main_title,
      ...(summary ? { sub_title_text: summary } : {}),
      select_list,
      submit_button: { text: '提交', key: key('submit') },
    }
  }
  return assertNever(view)
}

export function wecomInteractionInput(input: {
  taskId: string
  eventKey: string
  selectedItems: readonly { questionKey: string; optionIds: readonly string[] }[]
}): { interactionId: string; version: number; action: string; data?: unknown } | undefined {
  if (!input.taskId.startsWith('asabot-')) return undefined
  const [marker, versionText, action, encoded] = input.eventKey.split('|')
  if (marker !== 'asabot' || !action) return undefined
  const version = Number(versionText)
  if (!Number.isSafeInteger(version) || version < 0) return undefined
  let data: unknown
  if (encoded !== undefined) {
    try {
      data = Buffer.from(encoded, 'base64url').toString('utf8')
    } catch {
      return undefined
    }
  } else if (input.selectedItems.length > 0) {
    const selected = Object.fromEntries(
      input.selectedItems.map((item) => [
        item.questionKey,
        item.questionKey === 'asabot-options' || item.optionIds.length !== 1
          ? [...item.optionIds]
          : item.optionIds[0],
      ]),
    )
    data =
      input.selectedItems.length === 1 && input.selectedItems[0]?.questionKey === 'asabot-options'
        ? input.selectedItems[0].optionIds
        : selected
  }
  return { interactionId: input.taskId, version, action, ...(data === undefined ? {} : { data }) }
}

function supportedOptions(options: readonly { id: string; label: string }[]): boolean {
  return options.every((option) => [...option.label].length <= 10 && Buffer.byteLength(option.id) <= 128)
}

function assertNever(value: never): never {
  throw new TypeError(`不支持的企业微信交互 ${String(value)}`)
}
