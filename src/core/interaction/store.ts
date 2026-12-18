import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { ActorIdentity } from '../identity.ts'
import type { Storage } from '../storage/index.ts'
import type { Target } from '../target.ts'
import type {
  InteractionView,
  PersistentInteractionKind,
  PersistentInteractionState,
  UiMenuItem,
  UiOption,
} from './types.ts'

export interface StoredPollVote {
  actor: ActorIdentity
  optionIds: string[]
  submittedAt: number
}

export type StoredCloseReason = 'closed' | 'expired' | 'cancelled'

export type StoredInteractionConfig =
  | { kind: 'confirm' }
  | { kind: 'select'; options: readonly UiOption<unknown>[] }
  | { kind: 'multiSelect'; options: readonly UiOption<unknown>[]; min: number; max: number }
  | {
      kind: 'form'
      fields: Record<
        string,
        {
          label: string
          type: 'text' | 'number' | 'boolean' | 'select' | 'multiSelect'
          required?: boolean
          defaultValue?: unknown
          placeholder?: string
          multiline?: boolean
          min?: number
          max?: number
          options?: readonly UiOption<unknown>[]
        }
      >
      retries: number
      editable: string[]
      submittedFields: Record<string, unknown>
      textMode?: {
        index: number
        editing: boolean
        respondent?: string
        values: Record<string, unknown>
      }
    }
  | {
      kind: 'menu'
      rootItems: readonly UiMenuItem<unknown>[]
      stack: string[][]
    }
  | {
      kind: 'poll'
      title: string
      prompt?: string
      options: readonly UiOption<unknown>[]
      multiple: boolean
      allowChange: boolean
    }

export interface StoredInteraction {
  id: string
  plugin: string
  name: string
  kind: PersistentInteractionKind
  code?: string
  target: Target & { selfId: string }
  creatorUserId: string
  allowedUsers?: string[]
  messageId?: string
  version: number
  view: InteractionView
  config: StoredInteractionConfig
  payload: unknown
  state: PersistentInteractionState
  closeReason?: StoredCloseReason
  closeActor?: ActorIdentity
  closeNotified: boolean
  endsAt: number
  createdAt: number
  updatedAt: number
}

type Row = Record<string, unknown>

function parseRow(row: Row): StoredInteraction {
  return {
    id: String(row.id),
    plugin: String(row.plugin),
    name: String(row.name),
    kind: String(row.kind) as PersistentInteractionKind,
    ...(row.code == null ? {} : { code: String(row.code) }),
    target: JSON.parse(String(row.target)) as Target & { selfId: string },
    creatorUserId: String(row.creator_user_id),
    ...(row.allowed_users == null ? {} : { allowedUsers: JSON.parse(String(row.allowed_users)) as string[] }),
    ...(row.message_id == null ? {} : { messageId: String(row.message_id) }),
    version: Number(row.version),
    view: JSON.parse(String(row.view)) as InteractionView,
    config: JSON.parse(String(row.config)) as StoredInteractionConfig,
    payload: JSON.parse(String(row.payload)) as unknown,
    state: String(row.state) as PersistentInteractionState,
    ...(row.close_reason == null ? {} : { closeReason: String(row.close_reason) as StoredCloseReason }),
    ...(row.close_actor == null ? {} : { closeActor: JSON.parse(String(row.close_actor)) as ActorIdentity }),
    closeNotified: Number(row.close_notified) === 1,
    endsAt: Number(row.ends_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

function parseVote(row: Row): StoredPollVote {
  return {
    actor: JSON.parse(String(row.actor)) as ActorIdentity,
    optionIds: JSON.parse(String(row.option_ids)) as string[],
    submittedAt: Number(row.submitted_at),
  }
}

export class InteractionStore {
  private readonly storage: Storage

  constructor(storage: Storage) {
    this.storage = storage
  }

  private get db(): DatabaseSync {
    return this.storage.db
  }

  create(record: StoredInteraction): void {
    this.db
      .prepare(
        `INSERT INTO interactions (
          id, plugin, name, kind, code, target, creator_user_id, allowed_users,
          message_id, version, view, config, payload, state,
          close_reason, close_actor, close_notified, ends_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.plugin,
        record.name,
        record.kind,
        record.code ?? null,
        JSON.stringify(record.target),
        record.creatorUserId,
        record.allowedUsers ? JSON.stringify(record.allowedUsers) : null,
        record.messageId ?? null,
        record.version,
        JSON.stringify(record.view),
        JSON.stringify(record.config),
        JSON.stringify(record.payload ?? null),
        record.state,
        record.closeReason ?? null,
        record.closeActor ? JSON.stringify(record.closeActor) : null,
        record.closeNotified ? 1 : 0,
        record.endsAt,
        record.createdAt,
        record.updatedAt,
      )
  }

  get(id: string): StoredInteraction | undefined {
    const row = this.db.prepare('SELECT * FROM interactions WHERE id = ?').get(id) as Row | undefined
    return row ? parseRow(row) : undefined
  }

  listActive(): StoredInteraction[] {
    const rows = this.db
      .prepare("SELECT * FROM interactions WHERE state = 'active' ORDER BY ends_at ASC, created_at ASC")
      .all() as Row[]
    return rows.map(parseRow)
  }

  listPendingCloseNotifications(): StoredInteraction[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM interactions WHERE state <> 'active' AND close_notified = 0 ORDER BY updated_at ASC",
      )
      .all() as Row[]
    return rows.map(parseRow)
  }

  listByHandler(plugin: string, name: string, state?: PersistentInteractionState): StoredInteraction[] {
    const params: SQLInputValue[] = [plugin, name]
    let sql = 'SELECT * FROM interactions WHERE plugin = ? AND name = ?'
    if (state) {
      sql += ' AND state = ?'
      params.push(state)
    }
    sql += ' ORDER BY created_at DESC'
    return (this.db.prepare(sql).all(...params) as Row[]).map(parseRow)
  }

  hasActiveCode(code: string): boolean {
    const row = this.db.prepare("SELECT 1 FROM interactions WHERE code = ? AND state = 'active'").get(code)
    return row !== undefined
  }

  setMessageId(id: string, messageId: string, updatedAt = Date.now()): void {
    this.db
      .prepare('UPDATE interactions SET message_id = ?, updated_at = ? WHERE id = ?')
      .run(messageId, updatedAt, id)
  }

  updateProgress(
    id: string,
    kind: PersistentInteractionKind,
    version: number,
    view: InteractionView,
    config: StoredInteractionConfig,
    messageId?: string,
    updatedAt = Date.now(),
  ): boolean {
    const result = this.db
      .prepare(
        `UPDATE interactions
         SET kind = ?, version = ?, view = ?, config = ?, message_id = COALESCE(?, message_id), updated_at = ?
         WHERE id = ? AND state = 'active'`,
      )
      .run(kind, version, JSON.stringify(view), JSON.stringify(config), messageId ?? null, updatedAt, id)
    return Number(result.changes) > 0
  }

  finish(
    id: string,
    state: Exclude<PersistentInteractionState, 'active'>,
    options: {
      reason?: StoredCloseReason
      actor?: ActorIdentity
      notified?: boolean
      version?: number
      view?: InteractionView
      updatedAt?: number
    } = {},
  ): boolean {
    const updatedAt = options.updatedAt ?? Date.now()
    const notified = options.notified ? 1 : 0
    const reason = options.reason ?? null
    const actor = options.actor ? JSON.stringify(options.actor) : null
    if (options.version !== undefined && options.view !== undefined) {
      const result = this.db
        .prepare(
          `UPDATE interactions
           SET state = ?, close_reason = ?, close_actor = ?, close_notified = ?, version = ?, view = ?, updated_at = ?
           WHERE id = ? AND state = 'active'`,
        )
        .run(state, reason, actor, notified, options.version, JSON.stringify(options.view), updatedAt, id)
      return Number(result.changes) > 0
    }
    const result = this.db
      .prepare(
        `UPDATE interactions
         SET state = ?, close_reason = ?, close_actor = ?, close_notified = ?, updated_at = ?
         WHERE id = ? AND state = 'active'`,
      )
      .run(state, reason, actor, notified, updatedAt, id)
    return Number(result.changes) > 0
  }

  markCloseNotified(id: string): void {
    this.db.prepare('UPDATE interactions SET close_notified = 1 WHERE id = ?').run(id)
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM interactions WHERE id = ?').run(id)
  }

  hasEvent(interactionId: string, eventId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM interaction_events WHERE interaction_id = ? AND event_id = ?')
      .get(interactionId, eventId)
    return row !== undefined
  }

  recordEvent(interactionId: string, plugin: string, eventId: string, createdAt = Date.now()): boolean {
    const result = this.db
      .prepare(
        'INSERT OR IGNORE INTO interaction_events (interaction_id, plugin, event_id, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(interactionId, plugin, eventId, createdAt)
    return Number(result.changes) > 0
  }

  listVotes(interactionId: string): StoredPollVote[] {
    const rows = this.db
      .prepare(
        'SELECT actor, option_ids, submitted_at FROM interaction_votes WHERE interaction_id = ? ORDER BY submitted_at ASC, user_id ASC',
      )
      .all(interactionId) as Row[]
    return rows.map(parseVote)
  }

  upsertVote(
    interactionId: string,
    plugin: string,
    vote: StoredPollVote,
    allowChange: boolean,
    eventId?: string,
  ): 'recorded' | 'already-voted' | 'duplicate-event' {
    const db = this.db
    db.exec('BEGIN IMMEDIATE')
    try {
      if (eventId !== undefined) {
        const inserted = db
          .prepare(
            'INSERT OR IGNORE INTO interaction_events (interaction_id, plugin, event_id, created_at) VALUES (?, ?, ?, ?)',
          )
          .run(interactionId, plugin, eventId, vote.submittedAt)
        if (Number(inserted.changes) === 0) {
          db.exec('COMMIT')
          return 'duplicate-event'
        }
      }
      const existing = db
        .prepare('SELECT 1 FROM interaction_votes WHERE interaction_id = ? AND user_id = ?')
        .get(interactionId, vote.actor.userId)
      if (existing && !allowChange) {
        db.exec('COMMIT')
        return 'already-voted'
      }
      db.prepare(
        `INSERT INTO interaction_votes (interaction_id, plugin, user_id, actor, option_ids, submitted_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(interaction_id, user_id) DO UPDATE SET
           actor = excluded.actor,
           option_ids = excluded.option_ids,
           submitted_at = excluded.submitted_at`,
      ).run(
        interactionId,
        plugin,
        vote.actor.userId,
        JSON.stringify(vote.actor),
        JSON.stringify(vote.optionIds),
        vote.submittedAt,
      )
      db.prepare('UPDATE interactions SET updated_at = ? WHERE id = ?').run(vote.submittedAt, interactionId)
      db.exec('COMMIT')
      return 'recorded'
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}
