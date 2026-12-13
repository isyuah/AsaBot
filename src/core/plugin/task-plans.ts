import { randomUUID } from 'node:crypto'
import type { SQLInputValue } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { Storage } from '../storage/index.ts'
import {
  PlanClock,
  type PlanRule,
  type PlanTick,
  planRule,
  type RepeatOptions,
  type SkippedRange,
} from './recurrence.ts'
import { enqueueTask, type TaskSource } from './task-queue.ts'
import type { TaskState } from './tasks.ts'

export class TaskConflictError extends Error {}
export interface TaskOccurrence extends PlanTick {
  planId: string
  planKey: string
  revision: number
  trigger: 'automatic' | 'manual'
  occurrenceId: string
  target?: PlanRule['target']
}
export interface TaskPlan<T = unknown> extends TaskSource, PlanRule {
  id: string
  key: string
  revision: number
  version: number
  payload: T
  state: 'active' | 'paused' | 'completed'
  nextAt?: number
  lastAt?: number
  lastResult?: { taskId: string; state: TaskState; time: number }
  createdAt: number
  updatedAt: number
  blockedReason?: string
}
export interface PlanQuery {
  plugin?: string
  name?: string
  state?: TaskPlan['state']
  limit?: number
  offset?: number
}
export type PlanAction = 'pause' | 'resume' | 'skipNext' | 'runNow' | 'removePlan'
export interface PlanHandle<T> {
  repeat(payload: T, options: RepeatOptions): string
  getPlan(key: string): TaskPlan<T> | undefined
  listPlans(query?: Omit<PlanQuery, 'plugin' | 'name'>): { items: TaskPlan<T>[]; total: number }
  preview(options: RepeatOptions, count?: number): number[]
  pause(key: string): boolean
  resume(key: string): boolean
  skipNext(key: string): boolean
  runNow(key: string, requestId: string): string
  removePlan(key: string): boolean
}

type Row = Record<string, unknown>
const pending = "state IN ('pending','retry_wait','running','cancelling')"

export class TaskPlans {
  private readonly storage: Storage
  private readonly timezone: string
  private readonly active: (plugin: string, name: string) => boolean
  private readonly enabled: (plugin: string, target: PlanRule['target']) => boolean
  private readonly changed: () => void

  constructor(
    storage: Storage,
    timezone: string,
    active: TaskPlans['active'],
    enabled: TaskPlans['enabled'],
    changed: () => void,
  ) {
    this.storage = storage
    this.timezone = timezone
    this.active = active
    this.enabled = enabled
    this.changed = changed
  }

  private get db() {
    return this.storage.db
  }

  private write<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    let result: T
    try {
      result = work()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.changed()
    return result
  }

  private record<T>(row: Row): TaskPlan<T> {
    const rule: PlanRule = JSON.parse(String(row.rule))
    const plugin = String(row.plugin)
    const name = String(row.name)
    const blockedReason = !this.active(plugin, name)
      ? '任务处理器未激活'
      : !this.enabled(plugin, rule.target)
        ? '目标已停用'
        : undefined
    return {
      ...rule,
      id: String(row.id),
      plugin,
      name,
      key: String(row.key),
      revision: Number(row.revision),
      version: Number(row.version),
      payload: JSON.parse(String(row.payload)),
      policy: JSON.parse(String(row.policy)),
      state: row.state as TaskPlan['state'],
      nextAt: row.next_at === null ? undefined : Number(row.next_at),
      lastAt: row.last_at === null ? undefined : Number(row.last_at),
      lastResult: row.last_result === null ? undefined : JSON.parse(String(row.last_result)),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      blockedReason,
    }
  }

  get(id: string): TaskPlan | undefined {
    const row = this.db.prepare('SELECT * FROM task_plans WHERE id=?').get(id)
    return row ? this.record(row) : undefined
  }

  private find<T>(source: TaskSource, key: string): TaskPlan<T> | undefined {
    const row = this.db
      .prepare('SELECT * FROM task_plans WHERE plugin=? AND name=? AND key=?')
      .get(source.plugin, source.name, key)
    return row ? this.record<T>(row) : undefined
  }

  query<T = unknown>(query: PlanQuery = {}) {
    const conditions: string[] = []
    const values: SQLInputValue[] = []
    for (const column of ['plugin', 'name', 'state'] as const) {
      const value = query[column]
      if (value !== undefined) {
        conditions.push(`${column}=?`)
        values.push(value)
      }
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const total = Number(
      this.db.prepare(`SELECT count(*) AS total FROM task_plans ${where}`).get(...values)?.total,
    )
    const rows = this.db
      .prepare(`SELECT * FROM task_plans ${where} ORDER BY state,next_at,rowid LIMIT ? OFFSET ?`)
      .all(...values, query.limit ?? 25, query.offset ?? 0)
    return { total, items: rows.map((row) => this.record<T>(row)) }
  }

  skips(id: string): SkippedRange[] {
    return this.db
      .prepare('SELECT * FROM task_plan_skips WHERE plan_id=? ORDER BY created_at DESC,rowid DESC LIMIT 50')
      .all(id)
      .map((row) => ({
        from: Number(row.from_at),
        through: Number(row.through_at),
        reason: String(row.reason),
      }))
  }

  private rule(source: TaskSource, options: RepeatOptions, now: number) {
    const prior = this.find(source, options.key)
    const previous = prior?.schedule
    const anchor = previous && 'every' in previous ? previous.anchor : now
    const rule = planRule(options, previous && 'cron' in previous ? previous.timezone : this.timezone, anchor)
    return { prior, rule, clock: new PlanClock(rule) }
  }

  private repeat(source: TaskSource, payload: unknown, options: RepeatOptions): string {
    const now = Date.now()
    const { prior, rule, clock } = this.rule(source, options, now)
    const json = JSON.stringify(payload)
    if (json === undefined) throw new TypeError('计划载荷需要可以序列化为 JSON')
    const id = prior?.id ?? randomUUID()
    const serialized = JSON.stringify(rule)
    if (prior) {
      const saved = this.db.prepare('SELECT rule FROM task_plans WHERE id=?').get(id)
      if (
        saved?.rule === serialized &&
        isDeepStrictEqual(prior.payload, JSON.parse(json)) &&
        isDeepStrictEqual(prior.policy, source.policy)
      )
        return id
    }
    const next = clock.next(Math.max(now, prior?.lastAt ?? -Infinity))
    const state = prior?.state === 'paused' ? 'paused' : next === undefined ? 'completed' : 'active'
    return this.write(() => {
      this.db
        .prepare(`INSERT INTO task_plans(id,plugin,name,key,revision,version,rule,payload,policy,state,next_at,created_at,updated_at)
        VALUES(?,?,?,?,1,1,?,?,?,?,?,?,?) ON CONFLICT(plugin,name,key) DO UPDATE SET
        revision=revision+1,version=version+1,rule=excluded.rule,payload=excluded.payload,policy=excluded.policy,
        state=excluded.state,next_at=excluded.next_at,last_result=NULL,updated_at=excluded.updated_at`)
        .run(
          id,
          source.plugin,
          source.name,
          options.key,
          serialized,
          json,
          JSON.stringify(source.policy),
          state,
          next ?? null,
          now,
          now,
        )
      return id
    })
  }

  preview(plan: TaskPlan, count = 5) {
    const clock = new PlanClock(plan)
    const first =
      plan.state === 'paused' ? clock.next(Math.max(Date.now(), plan.lastAt ?? -Infinity)) : plan.nextAt
    return clock.preview(first, count)
  }

  bind<T>(source: TaskSource, assertActive: () => void): PlanHandle<T> {
    const getPlan = (key: string) => {
      assertActive()
      return this.find<T>(source, key)
    }
    const modify = (key: string, action: Exclude<PlanAction, 'runNow'>) => {
      const plan = getPlan(key)
      if (!plan) return false
      this.action(plan.id, action, plan.version)
      return true
    }
    return {
      getPlan,
      repeat: (payload, options) => {
        assertActive()
        return this.repeat(source, payload, options)
      },
      listPlans: (query = {}) => {
        assertActive()
        return this.query<T>({ ...query, plugin: source.plugin, name: source.name })
      },
      preview: (options, count) => {
        assertActive()
        const now = Date.now()
        const { clock } = this.rule(source, options, now)
        return clock.preview(clock.next(now), count)
      },
      pause: (key) => modify(key, 'pause'),
      resume: (key) => modify(key, 'resume'),
      skipNext: (key) => modify(key, 'skipNext'),
      removePlan: (key) => modify(key, 'removePlan'),
      runNow: (key, requestId) => {
        const plan = getPlan(key)
        if (!plan) throw new TaskConflictError('计划不存在')
        const result = this.action(plan.id, 'runNow', plan.version, requestId)
        if (!result.taskId) throw new TaskConflictError('未生成手动实例')
        return result.taskId
      },
    }
  }

  action(id: string, action: PlanAction, version: number, requestId?: string): { taskId?: string } {
    return this.write(() => {
      const plan = this.get(id)
      if (!plan) throw new TaskConflictError('计划已移除')
      const now = Date.now()
      if (action === 'runNow' && requestId) {
        const existing = this.db
          .prepare('SELECT task_id FROM task_plan_requests WHERE plan_id=? AND request_id=? AND expires_at>?')
          .get(id, requestId, now)
        if (existing) return { taskId: String(existing.task_id) }
      }
      if (plan.version !== version) throw new TaskConflictError('计划已更新，请刷新后重试')
      if (action === 'runNow') {
        if (!requestId?.trim() || plan.blockedReason)
          throw new TaskConflictError(plan.blockedReason ?? '需要请求 ID')
        const taskId = this.enqueue(plan, { scheduledAt: now }, 'manual')
        this.db
          .prepare(
            'INSERT OR REPLACE INTO task_plan_requests(plan_id,request_id,plugin,task_id,expires_at) VALUES (?,?,?,?,?)',
          )
          .run(id, requestId, plan.plugin, taskId, now + 86400000)
        return { taskId }
      }
      if (action === 'removePlan') {
        this.db
          .prepare(
            `UPDATE tasks SET state='cancelled',finished_at=?,updated_at=?,cancel_reason='removed',error='计划已移除' WHERE plan_id=? AND state IN ('pending','retry_wait')`,
          )
          .run(now, now, id)
        this.db.prepare('DELETE FROM task_plans WHERE id=?').run(id)
        return {}
      }
      const clock = new PlanClock(plan)
      if (action === 'pause') {
        if (plan.state !== 'active') throw new TaskConflictError('仅运行中的计划可暂停')
        plan.state = 'paused'
      } else if (action === 'resume') {
        if (plan.state !== 'paused') throw new TaskConflictError('仅暂停的计划可恢复')
        plan.nextAt = clock.next(Math.max(now, plan.lastAt ?? -Infinity, (plan.nextAt ?? 0) - 1))
        plan.state = plan.nextAt === undefined ? 'completed' : 'active'
      } else {
        if (plan.state !== 'active' || plan.nextAt === undefined)
          throw new TaskConflictError('没有可跳过的时刻')
        if (plan.nextAt <= now) {
          if (!this.active(plan.plugin, plan.name)) throw new TaskConflictError('处理器未激活')
          this.generate(plan, clock, plan.nextAt, now)
        }
        if (plan.nextAt !== undefined) {
          this.skip(plan, { from: plan.nextAt, through: plan.nextAt, reason: 'manual' }, now)
          plan.lastAt = plan.nextAt
          plan.nextAt = clock.next(plan.nextAt)
          if (plan.nextAt === undefined) plan.state = 'completed'
        }
      }
      this.advance(plan, now)
      return {}
    })
  }

  private skip(plan: TaskPlan, range: SkippedRange, now: number) {
    this.db
      .prepare(
        'INSERT INTO task_plan_skips(plan_id,plugin,from_at,through_at,reason,created_at) VALUES (?,?,?,?,?,?)',
      )
      .run(plan.id, plan.plugin, range.from, range.through, range.reason, now)
  }

  private advance(plan: TaskPlan, now: number) {
    const result = this.db
      .prepare(
        `UPDATE task_plans SET state=?,next_at=?,last_at=?,updated_at=?,version=version+1 WHERE id=? AND version=?`,
      )
      .run(plan.state, plan.nextAt ?? null, plan.lastAt ?? null, now, plan.id, plan.version)
    if (!result.changes) throw new TaskConflictError('计划版本已变化')
  }

  private enqueue(plan: TaskPlan, tick: PlanTick, trigger: TaskOccurrence['trigger'], queued = false) {
    return enqueueTask(
      this.db,
      plan,
      plan.key,
      JSON.stringify(plan.payload),
      tick.scheduledAt,
      {
        ...tick,
        planId: plan.id,
        planKey: plan.key,
        revision: plan.revision,
        trigger,
        target: plan.target,
      },
      plan.maxConcurrent,
      queued,
    )
  }

  private generate(plan: TaskPlan, clock: PlanClock, first: number, now: number) {
    const { ticks, skips, next, last } = clock.due(first, now)
    const busy =
      plan.overlap !== 'parallel' &&
      this.db.prepare(`SELECT 1 FROM tasks WHERE plan_id=? AND ${pending} LIMIT 1`).get(plan.id)
    const disabled = !this.enabled(plan.plugin, plan.target)
    if (disabled || (busy && plan.overlap === 'skip'))
      this.skip(plan, { from: first, through: last, reason: disabled ? 'disabled' : 'overlap' }, now)
    else for (const range of skips) this.skip(plan, range, now)
    if (disabled || (busy && plan.overlap === 'skip')) ticks.length = 0
    else if (busy && plan.overlap === 'queueLatest') {
      const latest = ticks.at(-1)
      if (latest) {
        const queued = this.db
          .prepare(
            "SELECT id,scheduled_at FROM tasks WHERE plan_id=? AND state='pending' AND queued_latest=1 AND attempt=0",
          )
          .get(plan.id)
        if (queued) {
          this.skip(
            plan,
            { from: Number(queued.scheduled_at), through: Number(queued.scheduled_at), reason: 'superseded' },
            now,
          )
          this.db
            .prepare(
              "UPDATE tasks SET state='cancelled',error='已合并到下一次触发',finished_at=?,updated_at=? WHERE id=?",
            )
            .run(now, now, String(queued.id))
        }
        for (const tick of ticks.slice(0, -1))
          this.skip(plan, { from: tick.scheduledAt, through: tick.scheduledAt, reason: 'overlap' }, now)
        this.enqueue(plan, latest, 'automatic', true)
      }
    } else for (const tick of ticks) this.enqueue(plan, tick, 'automatic')
    plan.nextAt = next
    plan.lastAt = last
    if (next === undefined) plan.state = 'completed'
  }

  /** Only activated handler ranges are touched, including when another plugin has years of backlog. */
  pump(source: TaskSource, now: number): number {
    const first = this.db
      .prepare(
        "SELECT next_at FROM task_plans WHERE plugin=? AND name=? AND state='active' ORDER BY next_at LIMIT 1",
      )
      .get(source.plugin, source.name)
    if (!first) return Infinity
    if (Number(first.next_at) > now) return Number(first.next_at)
    this.write(() => {
      const rows = this.db
        .prepare(
          "SELECT * FROM task_plans WHERE plugin=? AND name=? AND state='active' AND next_at<=? ORDER BY next_at LIMIT 32",
        )
        .all(source.plugin, source.name, now)
      for (const row of rows) {
        const plan = this.record(row)
        this.generate(plan, new PlanClock(plan), Number(row.next_at), now)
        this.advance(plan, now)
      }
    })
    return Infinity
  }
}
