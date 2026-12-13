import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TaskOccurrence } from './task-plans.ts'
import type { TaskPolicy } from './tasks.ts'

export interface TaskSource {
  plugin: string
  name: string
  policy: TaskPolicy
}

export function enqueueTask(
  db: DatabaseSync,
  source: TaskSource,
  key: string,
  payload: string,
  runAt: number,
  occurrence?: Omit<TaskOccurrence, 'occurrenceId'>,
  parallelism?: number,
  queuedLatest = false,
): string {
  const id = randomUUID()
  const now = Date.now()
  db.prepare(`INSERT INTO tasks (id,plugin,name,key,payload,state,run_at,next_run_at,created_at,updated_at,policy,
    plan_id,plan_revision,trigger,scheduled_at,occurrence,parallelism,queued_latest)
    VALUES (?,?,?,?,?,'pending',?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id,
    source.plugin,
    source.name,
    key,
    payload,
    Math.trunc(runAt),
    Math.trunc(runAt),
    now,
    now,
    JSON.stringify(source.policy),
    occurrence?.planId ?? null,
    occurrence?.revision ?? null,
    occurrence?.trigger ?? null,
    occurrence?.scheduledAt ?? null,
    occurrence ? JSON.stringify({ ...occurrence, occurrenceId: id }) : null,
    parallelism ?? null,
    Number(queuedLatest),
  )
  return id
}
