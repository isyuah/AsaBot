import { Cron } from 'croner'
import { type Target, targetSchema } from '../target.ts'
import { parseDuration } from '../utils/duration.ts'

type Instant = number | Date
type Duration = number | string
export type TaskSchedule = { cron: string; timezone?: string } | { every: Duration; anchor?: Instant }
export type MisfirePolicy =
  | { mode: 'skip' }
  | { mode: 'latest'; maxAge?: Duration }
  | { mode: 'catchUp'; limit: number; maxAge?: Duration }
export type RepeatOptions = {
  key: string
  target?: Target | string
  schedule: TaskSchedule
  startAt?: Instant
  endAt?: Instant
  tolerance?: Duration
  misfire?: MisfirePolicy
} & ({ overlap?: 'skip' | 'queueLatest' } | { overlap: 'parallel'; maxConcurrent: number })

export interface PlanRule {
  schedule: { cron: string; timezone: string } | { every: number; anchor: number }
  startAt?: number
  endAt?: number
  tolerance: number
  misfire: { mode: 'skip' | 'latest' | 'catchUp'; limit: number; maxAge?: number }
  overlap: 'skip' | 'queueLatest' | 'parallel'
  maxConcurrent: number
  target?: Target & { selfId: string }
}

function instant(value: Instant): number {
  const ms = Number(value)
  if (!Number.isSafeInteger(ms) || !Number.isFinite(new Date(ms).getTime()))
    throw new RangeError('无效的计划时刻')
  return ms
}

function duration(value: Duration): number {
  const ms = parseDuration(value)
  if (!Number.isSafeInteger(ms)) throw new RangeError('时长需要使用整数毫秒')
  return ms
}

export function planRule(options: RepeatOptions, timezone: string, anchor: number): PlanRule {
  if (!options.key.trim()) throw new TypeError('周期计划需要非空逻辑键')
  const { schedule } = options
  const interval = 'every' in schedule
  if (interval === 'cron' in schedule) throw new TypeError('计划需要一种时间规则')
  let rule: PlanRule['schedule']
  if ('every' in schedule) {
    const every = duration(schedule.every)
    if (every < 1000) throw new RangeError('计划间隔至少为 1 秒')
    rule = { every, anchor: instant(schedule.anchor ?? anchor) }
  } else {
    const zone = schedule.timezone ?? timezone
    new Intl.DateTimeFormat('en', { timeZone: zone })
    rule = { cron: schedule.cron.trim(), timezone: zone }
  }
  const startAt = options.startAt === undefined ? undefined : instant(options.startAt)
  const endAt = options.endAt === undefined ? undefined : instant(options.endAt)
  if (startAt !== undefined && endAt !== undefined && startAt >= endAt)
    throw new RangeError('计划结束时刻应晚于开始时刻')
  const policy = options.misfire ?? { mode: 'latest' }
  const limit = policy.mode === 'catchUp' ? policy.limit : 1
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new RangeError('单次补跑上限应为 1 至 1000')
  const maxConcurrent = options.overlap === 'parallel' ? options.maxConcurrent : 1
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new RangeError('并发上限必须为正整数')
  const target = options.target === undefined ? undefined : targetSchema.parse(options.target)
  if (target && !target.selfId) throw new TypeError('周期计划的目标需指定机器人账号')
  return {
    schedule: rule,
    startAt,
    endAt,
    tolerance: duration(options.tolerance ?? 30000),
    misfire: {
      mode: policy.mode,
      limit,
      ...(policy.mode !== 'skip' && policy.maxAge !== undefined ? { maxAge: duration(policy.maxAge) } : {}),
    },
    overlap: options.overlap ?? 'skip',
    maxConcurrent,
    ...(target?.selfId ? { target: { ...target, selfId: target.selfId } } : {}),
  }
}

export interface PlanTick {
  scheduledAt: number
  from?: number
  through?: number
}
export interface SkippedRange {
  from: number
  through: number
  reason: string
}

/** Forward calculation and bounded reverse lookup share the persisted calendar and timezone. */
export class PlanClock {
  private readonly rule: PlanRule
  private readonly cron?: Cron
  constructor(rule: PlanRule) {
    this.rule = rule
    if ('cron' in rule.schedule)
      this.cron = new Cron(rule.schedule.cron, { paused: true, timezone: rule.schedule.timezone })
  }

  next(after: number): number | undefined {
    const { schedule, startAt, endAt } = this.rule
    const lower = Math.max(after + 1, startAt ?? -Infinity)
    if (endAt !== undefined && lower >= endAt) return undefined
    const time =
      'every' in schedule
        ? schedule.anchor +
          Math.max(0, Math.ceil((lower - schedule.anchor) / schedule.every)) * schedule.every
        : this.cron?.nextRun(new Date(lower - 1))?.getTime()
    return time !== undefined && time >= lower && time <= 8.64e15 && time < (endAt ?? Infinity)
      ? time
      : undefined
  }

  preview(first: number | undefined, count = 5): number[] {
    if (!Number.isInteger(count) || count < 1 || count > 100) throw new RangeError('预览次数应为 1 至 100')
    const result: number[] = []
    for (let cursor = first; cursor !== undefined && result.length < count; cursor = this.next(cursor))
      result.push(cursor)
    return result
  }

  private recent(first: number, until: number, count: number): number[] {
    const { schedule, endAt } = this.rule
    const upper = Math.min(until, (endAt ?? Infinity) - 1)
    if (upper < first) return []
    if ('every' in schedule) {
      const periods = Math.floor((upper - first) / schedule.every)
      return Array.from(
        { length: Math.min(periods + 1, count) },
        (_, index) => first + (periods - index) * schedule.every,
      )
    }
    // Croner excludes the reference second. Include a tick anywhere in the current second.
    return (this.cron?.previousRuns(count, new Date(Math.floor(upper / 1000) * 1000 + 1000)) ?? [])
      .map((date) => date.getTime())
      .filter((at) => at >= first && at <= upper)
  }

  due(first: number, now: number) {
    const ticks: PlanTick[] = []
    const skips: SkippedRange[] = []
    const next = this.next(now)
    const { misfire, tolerance } = this.rule
    const second = this.next(first)
    if ((second === undefined || second > now) && now - first <= tolerance) {
      ticks.push({ scheduledAt: first })
      return { ticks, skips, next, last: first }
    }
    const times = this.recent(first, now, misfire.limit + 2)
    const last = times[0] ?? first
    const exact = last === now
    if (exact) times.shift()
    const floor = now - (misfire.maxAge ?? Infinity)
    const oldest = misfire.mode === 'skip' ? undefined : first >= floor ? first : this.next(floor - 1)
    const latest = times[0]
    if (latest !== undefined) {
      if (oldest === undefined || oldest > latest)
        skips.push({ from: first, through: latest, reason: misfire.mode === 'skip' ? 'misfire' : 'maxAge' })
      else {
        const selected = times.filter((at) => at >= oldest).slice(0, misfire.limit)
        const cut = times[selected.length]
        if (misfire.mode === 'catchUp' && cut !== undefined && cut >= oldest)
          skips.push({ from: oldest, through: cut, reason: 'limit' })
        if (oldest > first)
          skips.push({
            from: first,
            through: this.recent(first, oldest - 1, 1)[0] ?? first,
            reason: 'maxAge',
          })
        if (misfire.mode === 'latest') ticks.push({ scheduledAt: latest, from: oldest, through: latest })
        else for (const scheduledAt of selected.reverse()) ticks.push({ scheduledAt })
      }
    }
    if (exact) ticks.push({ scheduledAt: now })
    return { ticks, skips, next, last }
  }
}
