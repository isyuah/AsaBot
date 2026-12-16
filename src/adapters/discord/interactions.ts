import type {
  APIActionRowComponent,
  APIButtonComponentWithCustomId,
  APIStringSelectComponent,
} from 'discord.js'
import type { InteractionCard, InteractionView } from '../../core/interaction/types.ts'
import type { DiscordAction, DiscordDelivery } from './transport.ts'

function description(view: InteractionView) {
  const lines = [view.title]
  if ('prompt' in view && view.prompt) lines.push(view.prompt)
  if (view.kind === 'menu' && view.path.length) lines.push(view.path.join(' / '))
  if (view.kind === 'paginate') lines.push(`第 ${view.page} 页`)
  if (view.kind === 'poll')
    lines.push(...view.snapshot.counts.map(({ label, count }) => `${label} · ${count}`))
  return lines.join('\n')
}

export function canPresent(view: InteractionView) {
  if (view.kind === 'form' || description(view).length > 1970) return false
  const options = view.kind === 'menu' ? view.items : 'options' in view ? view.options : []
  return options.length <= 25 && options.every(({ label, id }) => label.length <= 100 && id.length <= 100)
}

export function renderCard(card: InteractionCard): DiscordDelivery {
  const { view } = card
  const content = description(view)
  if (card.closed || (view.kind === 'poll' && view.snapshot.closed)) {
    return { content: `${content}\n已结束`, components: [] }
  }
  if (!canPresent(view)) throw new Error('交互组件超过 Discord 的显示限制')
  const components: APIActionRowComponent<APIButtonComponentWithCustomId | APIStringSelectComponent>[] = []
  const customId = (action: string) => `asa:${card.id}:${card.version}:${action}`
  const options = view.kind === 'menu' ? view.items : 'options' in view ? view.options : []
  if (options.length) {
    const action = view.kind === 'multiSelect' ? 'submit' : view.kind === 'poll' ? 'vote' : 'select'
    const max =
      view.kind === 'multiSelect' ? view.max : view.kind === 'poll' && view.multiple ? options.length : 1
    components.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: customId(action),
          min_values: view.kind === 'multiSelect' ? view.min : 1,
          max_values: Math.min(max, options.length),
          options: options.map(({ label, id }) => ({ label, value: id })),
        },
      ],
    })
  }
  const buttons: APIButtonComponentWithCustomId[] = []
  for (const { id, label } of card.actions) {
    if (id === 'submit' || id === 'vote' || id.startsWith('select:')) continue
    buttons.push({
      type: 2,
      label,
      style: id === 'yes' ? 3 : id === 'close' ? 4 : 2,
      custom_id: customId(id),
    })
  }
  if (buttons.length) components.push({ type: 1, components: buttons })
  return { content, components }
}

export function actionInput(action: DiscordAction) {
  const match =
    /^asa:(asabot-[\da-f-]+):(\d{1,12}):(yes|no|cancel|select|submit|vote|previous|next|back|close)$/.exec(
      action.customId,
    )
  if (!match?.[1] || !match[3]) return undefined
  const name = match[3]
  const data = name === 'select' ? action.values?.[0] : action.values
  return { interactionId: match[1], version: Number(match[2]), action: name, data }
}
