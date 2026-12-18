import type { Target } from '../target.ts'
import type { InteractionCard, InteractionView } from './types.ts'

export function actionIds(view: InteractionView): InteractionCard['actions'] {
  switch (view.kind) {
    case 'confirm':
      return [
        { id: 'yes', label: '是' },
        { id: 'no', label: '否' },
        { id: 'cancel', label: '取消' },
      ]
    case 'select':
      return [
        ...view.options.map((option) => ({ id: `select:${option.id}`, label: option.label })),
        { id: 'cancel', label: '取消' },
      ]
    case 'multiSelect':
      return [
        { id: 'submit', label: '提交选择' },
        { id: 'cancel', label: '取消' },
      ]
    case 'form':
      return [
        { id: 'submit', label: '提交' },
        { id: 'cancel', label: '取消' },
      ]
    case 'paginate':
      return [
        ...(view.hasPrevious ? [{ id: 'previous', label: '上一页' }] : []),
        ...(view.hasNext ? [{ id: 'next', label: '下一页' }] : []),
        ...view.options.map((option) => ({ id: `select:${option.id}`, label: option.label })),
        { id: 'cancel', label: '取消' },
      ]
    case 'menu':
      return [
        ...(view.path.length ? [{ id: 'back', label: '返回' }] : []),
        ...view.items.map((item) => ({ id: `select:${item.id}`, label: item.label })),
        { id: 'cancel', label: '取消' },
      ]
    case 'poll':
      return [
        { id: 'vote', label: '投票' },
        { id: 'close', label: '结束投票' },
      ]
  }
}

export function sameTarget(left: Target, right: Target): boolean {
  return (
    left.platform === right.platform &&
    left.selfId === right.selfId &&
    left.type === right.type &&
    left.id === right.id &&
    left.thread?.id === right.thread?.id &&
    left.thread?.rootMessageId === right.thread?.rootMessageId
  )
}

export function textScope(target: Target, userId: string): string {
  return JSON.stringify([
    target.platform,
    target.selfId,
    target.type,
    target.id,
    target.thread?.id,
    target.thread?.rootMessageId,
    userId,
  ])
}

export function targetScope(target: Target): string {
  return JSON.stringify([
    target.platform,
    target.selfId,
    target.type,
    target.id,
    target.thread?.id,
    target.thread?.rootMessageId,
  ])
}

export function pollCode(interactionId: string): string {
  return interactionId.slice('asabot-'.length).replaceAll('-', '').slice(0, 8).toLowerCase()
}
