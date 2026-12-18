import type { SendResult } from '../bot.ts'
import type { Session } from '../event/types.ts'
import type { ActorIdentity } from '../identity.ts'
import type { Sendable } from '../message/index.ts'
import type { Target } from '../target.ts'

export type UiTerminalStatus = 'cancelled' | 'expired' | 'replaced' | 'invalid'

export type UiResult<Value> =
  | {
      status: 'submitted'
      value: Value
      actor: { platform: string; selfId: string; userId: string }
      interactionId: string
    }
  | { status: UiTerminalStatus; interactionId: string }

export interface UiOptions {
  timeout?: string | number
  signal?: AbortSignal
  allowedUsers?: readonly string[]
}

export interface UiOption<Value> {
  id: string
  label: string
  value: Value
}

export interface UiChoiceOptions<Value> extends UiOptions {
  title: string
  prompt?: string
  options: readonly UiOption<Value>[]
}

export interface UiMultiSelectOptions<Value> extends UiChoiceOptions<Value> {
  min?: number
  max?: number
}

type UiFieldValidator<Value> = {
  validate(value: Value): true | string | Promise<true | string>
}['validate']

interface UiFormFieldBase<Value> {
  label: string
  required?: boolean
  defaultValue?: Value
  validate?: UiFieldValidator<Value>
}

export type UiFormField<Value = unknown> =
  | (UiFormFieldBase<string> & { type: 'text'; multiline?: boolean; placeholder?: string })
  | (UiFormFieldBase<number> & { type: 'number'; min?: number; max?: number; placeholder?: string })
  | (UiFormFieldBase<boolean> & { type: 'boolean' })
  | (UiFormFieldBase<Value> & { type: 'select'; options: readonly UiOption<Value>[] })
  | (UiFormFieldBase<readonly Value[]> & {
      type: 'multiSelect'
      options: readonly UiOption<Value>[]
      min?: number
      max?: number
    })

export type UiFormFields = Record<string, UiFormField<unknown>>
type UiFormFieldValue<Field> = (
  Field extends { type: 'text' }
    ? string
    : Field extends { type: 'number' }
      ? number
      : Field extends { type: 'boolean' }
        ? boolean
        : Field extends { type: 'multiSelect'; options: readonly UiOption<infer Value>[] }
          ? readonly Value[]
          : Field extends { type: 'select'; options: readonly UiOption<infer Value>[] }
            ? Value
            : never
) extends infer Value
  ? Field extends { required: true } | { defaultValue: unknown }
    ? Value
    : Value | undefined
  : never
export type UiFormValue<Fields extends UiFormFields> = {
  [Key in keyof Fields]: UiFormFieldValue<Fields[Key]>
}

export interface UiFormOptions<Fields extends UiFormFields> extends UiOptions {
  title: string
  description?: string
  fields: Fields
  retries?: number
}

export interface UiPage<Value, Cursor> {
  items: readonly UiOption<Value>[]
  nextCursor?: Cursor
}

export interface UiPaginateOptions<Value, Cursor> extends UiOptions {
  title: string
  prompt?: string
  load(cursor: Cursor | undefined, signal: AbortSignal): Promise<UiPage<Value, Cursor>>
}

export interface UiMenuItem<Value> extends UiOption<Value | undefined> {
  children?: readonly UiMenuItem<Value>[]
}

export interface UiMenuOptions<Value> extends UiOptions {
  title: string
  items: readonly UiMenuItem<Value>[]
}

export interface UiPollOptions<Value> extends UiOptions {
  title: string
  prompt?: string
  options: readonly UiOption<Value>[]
  multiple?: boolean
  allowChange?: boolean
}

export interface UiPollVote<Value> {
  actor: { platform: string; selfId: string; userId: string }
  optionIds: readonly string[]
  values: readonly Value[]
  submittedAt: number
}

export interface UiPollSnapshot<Value> {
  interactionId: string
  code: string
  title: string
  options: readonly UiOption<Value>[]
  votes: readonly UiPollVote<Value>[]
  counts: readonly { id: string; label: string; count: number }[]
  closed: boolean
  endsAt: number
}

export interface UiPollHandle<Value> {
  readonly interactionId: string
  readonly result: Promise<UiPollSnapshot<Value>>
  snapshot(): UiPollSnapshot<Value>
  close(): Promise<UiPollSnapshot<Value>>
}

export interface SessionUi {
  confirm(options: { title: string; prompt?: string } & UiOptions): Promise<UiResult<boolean>>
  select<Value>(options: UiChoiceOptions<Value>): Promise<UiResult<Value>>
  multiSelect<Value>(options: UiMultiSelectOptions<Value>): Promise<UiResult<readonly Value[]>>
  form<Fields extends UiFormFields>(options: UiFormOptions<Fields>): Promise<UiResult<UiFormValue<Fields>>>
  paginate<Value, Cursor>(options: UiPaginateOptions<Value, Cursor>): Promise<UiResult<Value>>
  carousel<Value>(options: UiChoiceOptions<Value>): Promise<UiResult<Value>>
  menu<Value>(options: UiMenuOptions<Value>): Promise<UiResult<{ value: Value; path: readonly string[] }>>
  poll<Value>(options: UiPollOptions<Value>): Promise<UiPollHandle<Value>>
}

export type InteractionView =
  | { kind: 'confirm'; title: string; prompt?: string }
  | { kind: 'select'; title: string; prompt?: string; options: readonly UiOption<unknown>[] }
  | {
      kind: 'multiSelect'
      title: string
      prompt?: string
      options: readonly UiOption<unknown>[]
      min: number
      max: number
    }
  | {
      kind: 'form'
      title: string
      description?: string
      fields: readonly {
        name: string
        label: string
        type: 'text' | 'number' | 'boolean' | 'select' | 'multiSelect'
        required: boolean
        disabled?: boolean
        displayValue?: string
        error?: string
        defaultValue?: unknown
        placeholder?: string
        multiline?: boolean
        min?: number
        max?: number
        options?: readonly UiOption<unknown>[]
      }[]
      error?: string
    }
  | {
      kind: 'paginate'
      title: string
      prompt?: string
      options: readonly UiOption<unknown>[]
      hasPrevious: boolean
      hasNext: boolean
      page: number
    }
  | { kind: 'menu'; title: string; path: readonly string[]; items: readonly UiMenuItem<unknown>[] }
  | {
      kind: 'poll'
      title: string
      prompt?: string
      options: readonly UiOption<unknown>[]
      multiple: boolean
      snapshot: UiPollSnapshot<unknown>
    }

export interface InteractionCard {
  id: string
  version: number
  view: InteractionView
  actions: readonly { id: string; label: string }[]
  endsAt?: number
  closed?: boolean
  /** 标记由 SQLite 持久化的长周期交互卡片，供需要持久化按钮短键映射的适配器使用。 */
  persistent?: boolean
}

export interface InteractionProvider {
  canPresent(view: InteractionView): boolean
  present(session: Session, card: InteractionCard): Promise<SendResult>
  update(session: Session, messageId: string, card: InteractionCard): Promise<SendResult>
  close?(session: Session, messageId: string): Promise<void>
}

export interface InteractionInput {
  interactionId: string
  version: number
  action: string
  data?: unknown
  actor: { platform: string; selfId: string; userId: string }
  target: Target
  messageId?: string
  eventId: string
  updateView?: (card: InteractionCard) => Promise<void>
}

export type InteractionDispatchResult = 'handled' | 'stale' | false

export interface InteractionStart {
  interactionId: string
  readonly signal: AbortSignal
  status(): UiTerminalStatus | undefined
  next(): Promise<InteractionInput | UiTerminalStatus>
  update(view: InteractionView): Promise<void>
  close(status?: UiTerminalStatus): void
}

export interface InteractionWaitHooks {
  onWaiting(): void
  onResume(): void
  whenBranchInactive(): Promise<void>
}

export interface InteractionRuntime {
  readonly defaultTimeout: number
  readonly maxTimeout: number
  start(
    session: Session,
    owner: string,
    signal: AbortSignal,
    provider: InteractionProvider | undefined,
    view: InteractionView,
    options: UiOptions,
    wait?: InteractionWaitHooks,
  ): Promise<InteractionStart | undefined>
  handle(input: InteractionInput): InteractionDispatchResult
  consumeText(session: Session): { owner: string; settled: Promise<void> } | undefined
  poll<Value>(
    session: Session,
    owner: string,
    signal: AbortSignal,
    provider: InteractionProvider | undefined,
    options: UiPollOptions<Value>,
  ): Promise<UiPollHandle<Value>>
}

export type PersistentInteractionKind = 'confirm' | 'select' | 'multiSelect' | 'form' | 'menu' | 'poll'
export type PersistentInteractionState = 'active' | 'completed' | 'cancelled' | 'expired'

interface PersistentFormFieldBase<Value> {
  label: string
  required?: boolean
  defaultValue?: Value
}

export type PersistentFormField<Value = unknown> =
  | (PersistentFormFieldBase<string> & { type: 'text'; multiline?: boolean; placeholder?: string })
  | (PersistentFormFieldBase<number> & { type: 'number'; min?: number; max?: number; placeholder?: string })
  | (PersistentFormFieldBase<boolean> & { type: 'boolean' })
  | (PersistentFormFieldBase<Value> & { type: 'select'; options: readonly UiOption<Value>[] })
  | (PersistentFormFieldBase<readonly Value[]> & {
      type: 'multiSelect'
      options: readonly UiOption<Value>[]
      min?: number
      max?: number
    })

export type PersistentFormFields = Record<string, PersistentFormField<unknown>>

export type PersistentTargetOptions<Payload = unknown> = (
  | {
      session: Session
      target?: never
      creatorUserId?: string
    }
  | {
      session?: never
      target: Target | string
      creatorUserId?: string
    }
) & {
  allowedUsers?: readonly string[]
  payload?: Payload
  timeout?: string | number
}

export interface PersistentInteractionRecord<Payload = unknown> {
  readonly id: string
  readonly plugin: string
  readonly name: string
  readonly kind: PersistentInteractionKind
  readonly code?: string
  readonly target: Target & { selfId: string }
  readonly creatorUserId: string
  readonly allowedUsers?: readonly string[]
  readonly messageId?: string
  readonly version: number
  readonly payload: Payload
  readonly state: PersistentInteractionState
  readonly endsAt: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly poll?: UiPollSnapshot<unknown>
}

export type PersistentInteractionEvent<Payload = unknown> =
  | {
      readonly type: 'submit'
      readonly interaction: PersistentInteractionRecord<Payload>
      readonly payload: Payload
      readonly actor: ActorIdentity
      readonly value: unknown
      readonly eventId: string
    }
  | {
      readonly type: 'vote'
      readonly interaction: PersistentInteractionRecord<Payload>
      readonly payload: Payload
      readonly actor: ActorIdentity
      readonly snapshot: UiPollSnapshot<unknown>
      readonly eventId: string
    }
  | {
      readonly type: 'close'
      readonly interaction: PersistentInteractionRecord<Payload>
      readonly payload: Payload
      readonly reason: 'closed' | 'expired' | 'cancelled'
      readonly actor?: ActorIdentity
      readonly snapshot?: UiPollSnapshot<unknown>
    }

export interface PersistentInteractionContext {
  readonly signal: AbortSignal
  send(content: Sendable): Promise<SendResult>
  /**
   * 推进非 poll 持久交互到新视图并保持 active 状态；submit 回调中未调用 update 时交互会自动完成并关闭卡片。
   */
  update(view: Exclude<InteractionView, { kind: 'poll' | 'paginate' }>): Promise<void>
}

export type PersistentInteractionHandler<Payload = unknown> = (
  event: PersistentInteractionEvent<Payload>,
  context: PersistentInteractionContext,
) => unknown | Promise<unknown>

export interface PersistentInteractionHandle<Payload = unknown> {
  confirm(
    options: PersistentTargetOptions<Payload> & { title: string; prompt?: string },
  ): Promise<PersistentInteractionRecord<Payload>>
  select<Value>(
    options: PersistentTargetOptions<Payload> & {
      title: string
      prompt?: string
      options: readonly UiOption<Value>[]
    },
  ): Promise<PersistentInteractionRecord<Payload>>
  multiSelect<Value>(
    options: PersistentTargetOptions<Payload> & {
      title: string
      prompt?: string
      options: readonly UiOption<Value>[]
      min?: number
      max?: number
    },
  ): Promise<PersistentInteractionRecord<Payload>>
  form(
    options: PersistentTargetOptions<Payload> & {
      title: string
      description?: string
      fields: PersistentFormFields
      retries?: number
    },
  ): Promise<PersistentInteractionRecord<Payload>>
  menu<Value>(
    options: PersistentTargetOptions<Payload> & {
      title: string
      items: readonly UiMenuItem<Value>[]
    },
  ): Promise<PersistentInteractionRecord<Payload>>
  poll<Value>(
    options: PersistentTargetOptions<Payload> & {
      title: string
      prompt?: string
      options: readonly UiOption<Value>[]
      multiple?: boolean
      allowChange?: boolean
    },
  ): Promise<PersistentInteractionRecord<Payload>>
  get(id: string): PersistentInteractionRecord<Payload> | undefined
  list(filter?: { state?: PersistentInteractionState }): PersistentInteractionRecord<Payload>[]
  snapshot(id: string): UiPollSnapshot<unknown> | undefined
  close(id: string): Promise<PersistentInteractionRecord<Payload> | undefined>
  cancel(id: string): Promise<PersistentInteractionRecord<Payload> | undefined>
}
