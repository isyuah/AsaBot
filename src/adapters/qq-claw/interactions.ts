import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AdapterHost } from '../../core/adapter.ts'
import type { Session } from '../../core/event/index.ts'
import type {
  InteractionCard,
  InteractionInput,
  InteractionProvider,
  InteractionView,
} from '../../core/interaction/types.ts'
import type { QQClient } from './client.ts'
import { openid, platform } from './config.ts'
import { messageKey } from './message.ts'
import { button, keyboard } from './outgoing.ts'

export const interaction = z.looseObject({
  id: z.string().min(1),
  type: z.int(),
  application_id: z.string().optional(),
  group_openid: openid.optional(),
  user_openid: openid.optional(),
  group_member_openid: openid.optional(),
  data: z
    .looseObject({
      resolved: z
        .looseObject({
          button_data: z.string().optional(),
          button_id: z.string().optional(),
          message_id: z.string().optional(),
          feature_id: z.string().optional(),
          feedback_opt: z.string().optional(),
          checked: z.int().optional(),
          user_id: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
})
export type QQInteraction = z.output<typeof interaction>

function canPresent(view: InteractionView) {
  if (view.kind === 'form' || view.kind === 'multiSelect' || (view.kind === 'poll' && view.multiple))
    return false
  const options = view.kind === 'menu' ? view.items : view.kind === 'confirm' ? [] : view.options
  return options.length <= 22 && options.every((item) => [...item.label].length <= 10)
}
function title(view: InteractionView) {
  const lines = [view.title]
  if ('prompt' in view && view.prompt) lines.push(view.prompt)
  if (view.kind === 'paginate') lines.push(`第 ${view.page} 页`)
  if (view.kind === 'menu' && view.path.length) lines.push(view.path.join(' / '))
  if (view.kind === 'poll') {
    for (const item of view.snapshot.counts) lines.push(`${item.label} · ${item.count}`)
    if (view.snapshot.closed) lines.push('投票已结束')
  }
  return lines.join('\n')
}
interface ActiveCard {
  keys: string[]
  messageId?: string
  nextEvent?: string
  persistent?: boolean
  endsAt?: number
}
interface Callback extends Pick<InteractionInput, 'action' | 'data' | 'interactionId' | 'version'> {
  card: ActiveCard
}
interface PersistedQQCard {
  messageId: string
  endsAt?: number
  entries: [string, Pick<InteractionInput, 'action' | 'data' | 'interactionId' | 'version'>][]
}
const persistedQQKey = 'qq-claw:interactions'
const maxPersistedQQCards = 2000
export class QQInteractions implements InteractionProvider {
  readonly #host: AdapterHost
  readonly #client: QQClient
  readonly #selfId: string
  readonly #callbacks = new Map<string, Callback>()
  readonly #active = new Map<string, ActiveCard>()
  readonly #withEvent: <T>(session: Session, event: string, send: () => Promise<T>) => Promise<T>
  constructor(
    host: AdapterHost,
    client: QQClient,
    selfId: string,
    withEvent: <T>(session: Session, event: string, send: () => Promise<T>) => Promise<T>,
  ) {
    this.#host = host
    this.#client = client
    this.#selfId = selfId
    this.#withEvent = withEvent
    this.#loadPersistent()
  }
  #loadPersistent() {
    const saved = this.#host.connection?.store.get<PersistedQQCard[]>(persistedQQKey)
    if (!Array.isArray(saved)) return
    const now = Date.now()
    let pruned = false
    for (const item of saved) {
      if (item.endsAt !== undefined && item.endsAt <= now) {
        pruned = true
        continue
      }
      const card: ActiveCard = {
        keys: [],
        messageId: item.messageId,
        persistent: true,
        ...(item.endsAt === undefined ? {} : { endsAt: item.endsAt }),
      }
      for (const [key, binding] of item.entries) {
        card.keys.push(key)
        this.#callbacks.set(key, { ...binding, card })
      }
      this.#active.set(item.messageId, card)
    }
    if (pruned) this.#savePersistent()
  }
  #savePersistent() {
    const store = this.#host.connection?.store
    if (!store) return
    const now = Date.now()
    const items: PersistedQQCard[] = []
    for (const [messageId, card] of this.#active) {
      if (!card.persistent) continue
      if (card.endsAt !== undefined && card.endsAt <= now) {
        for (const key of card.keys) this.#callbacks.delete(key)
        this.#active.delete(messageId)
        continue
      }
      const entries: PersistedQQCard['entries'] = []
      for (const key of card.keys) {
        const binding = this.#callbacks.get(key)
        if (!binding) continue
        const { card: _card, ...rest } = binding
        entries.push([key, rest])
      }
      items.push({
        messageId,
        ...(card.endsAt === undefined ? {} : { endsAt: card.endsAt }),
        entries,
      })
    }
    store.set(persistedQQKey, items.slice(-maxPersistedQQCards))
  }
  canPresent = canPresent
  present(session: Session, card: InteractionCard) {
    return this.#render(session, card)
  }
  update(session: Session, messageId: string, card: InteractionCard) {
    return this.#render(session, card, messageId)
  }
  async close(_session: Session, id: string) {
    this.#remove(id)
  }
  #remove(id: string) {
    const active = this.#active.get(id)
    if (!active) return
    for (const key of active.keys) this.#callbacks.delete(key)
    this.#active.delete(id)
    if (active.persistent) this.#savePersistent()
  }
  async #render(session: Session, card: InteractionCard, previous?: string) {
    const active: ActiveCard = {
      keys: [],
      ...(card.persistent ? { persistent: true } : {}),
      ...(card.endsAt === undefined ? {} : { endsAt: card.endsAt }),
    }
    const buttons: ReturnType<typeof button>[] = []
    const add = (label: string, action: string, data?: unknown) => {
      const key = `asa:${randomUUID()}`
      const item = button(String(buttons.length), label, 1, key)
      active.keys.push(key)
      this.#callbacks.set(key, { action, data, interactionId: card.id, version: card.version, card: active })
      return item
    }
    try {
      if (!card.closed) {
        if (card.view.kind === 'poll')
          for (const option of card.view.options) buttons.push(add(option.label, 'vote', [option.id]))
        for (const { label, id } of card.actions) {
          if (id === 'vote') continue
          buttons.push(id.startsWith('select:') ? add(label, 'select', id.slice(7)) : add(label, id))
        }
      }
      const text = title(card.view)
      const send = () =>
        session.send(
          buttons.length ? { type: 'qq_claw:keyboard', data: { text, keyboard: keyboard(buttons) } } : text,
        )
      const event = previous ? this.#active.get(previous)?.nextEvent : undefined
      const sent = await (event ? this.#withEvent(session, event, send) : send())
      if (!card.closed && (!previous || this.#active.has(previous) || card.persistent)) {
        active.messageId = sent.messageId
        this.#active.set(sent.messageId, active)
        if (card.persistent) this.#savePersistent()
      }
      return sent
    } finally {
      if (!active.messageId) for (const key of active.keys) this.#callbacks.delete(key)
      if (previous && previous !== active.messageId) this.#remove(previous)
    }
  }

  async acknowledge(event: QQInteraction, eventId?: string) {
    if (event.type !== 11 && event.type !== 12) return
    const resolved = event.data?.resolved
    const key = resolved?.button_data
    let code = 0
    if (event.type === 11 && key?.startsWith('asa:')) {
      code = 3
      const binding = this.#callbacks.get(key)
      const userId = event.group_openid ? event.group_member_openid : event.user_openid
      if (binding && userId) {
        const { card, ...input } = binding
        const account = { platform, selfId: this.#selfId }
        const target = {
          ...account,
          type: event.group_openid ? ('group' as const) : ('private' as const),
          id: event.group_openid ?? userId,
        }
        const messageId = resolved?.message_id ? messageKey(target, resolved.message_id) : card.messageId
        if (!card.messageId || messageId === card.messageId) {
          const result = this.#host.interaction?.({
            ...input,
            target,
            messageId,
            actor: { ...account, userId },
            eventId: event.id,
          })
          if (result === 'handled') {
            card.nextEvent = eventId
            code = 0
          }
        }
      }
    }
    await this.#client.request('PUT', `/interactions/${encodeURIComponent(event.id)}`, { code })
  }
}
