import { randomUUID } from 'node:crypto'
import type { InteractionCard, InteractionInput, InteractionView } from '../../core/interaction/types.ts'

export function canPresent(view: InteractionView): boolean {
  if (view.kind === 'form' || view.kind === 'multiSelect' || (view.kind === 'poll' && view.multiple))
    return false
  const options = view.kind === 'menu' ? view.items : view.kind === 'confirm' ? [] : view.options
  return options.length <= 96 && content(view).length <= 4096
}

function content(view: InteractionView): string {
  const lines = [view.title]
  if ('prompt' in view && view.prompt) lines.push(view.prompt)
  if (view.kind === 'paginate') lines.push(`第 ${view.page} 页`)
  if (view.kind === 'menu' && view.path.length) lines.push(view.path.join(' / '))
  if (view.kind === 'poll') {
    for (const option of view.snapshot.counts) lines.push(`${option.label} · ${option.count}`)
    if (view.snapshot.closed) lines.push('投票已结束')
  }
  return lines.join('\n')
}

type Callback = Pick<InteractionInput, 'interactionId' | 'version' | 'action' | 'data'>

export function keyboard(card: InteractionCard) {
  const entries = new Map<string, Callback>()
  const button = (text: string, action: string, data?: unknown) => {
    const callback_data = `asa:${randomUUID()}`
    entries.set(callback_data, { interactionId: card.id, version: card.version, action, data })
    return { text, callback_data }
  }
  const buttons = []
  if (!card.closed) {
    if (card.view.kind === 'poll') {
      for (const item of card.view.options) buttons.push(button(item.label, 'vote', [item.id]))
    }
    for (const item of card.actions) {
      if (item.id === 'vote') continue
      buttons.push(
        item.id.startsWith('select:')
          ? button(item.label, 'select', item.id.slice(7))
          : button(item.label, item.id),
      )
    }
  }
  if (buttons.length > 100) throw new RangeError('Telegram 键盘最多支持 100 个按钮')
  const inline_keyboard = []
  const columns = card.view.kind === 'confirm' ? 3 : 2
  for (let index = 0; index < buttons.length; index += columns)
    inline_keyboard.push(buttons.slice(index, index + columns))
  return { entries, text: content(card.view), reply_markup: { inline_keyboard } }
}
