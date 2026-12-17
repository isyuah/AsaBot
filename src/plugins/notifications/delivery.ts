import { randomUUID } from 'node:crypto'
import type { App } from '../../core/app.ts'
import { DeliveryError } from '../../core/delivery.ts'
import { type Message, seg } from '../../core/message/index.ts'
import type { Context } from '../../core/plugin/context.ts'
import { parseTarget } from '../../core/target.ts'
import type { DeliveryStatus, DeliveryView } from './contracts.ts'
import { atomic, delivery, refresh } from './records.ts'
import { NotificationError } from './schema.ts'

export function deliveryIssue(app: App, owner: string, address: string) {
  const target = parseTarget(address)
  if (!target.selfId) return new DeliveryError(target, { code: 'NO_BOT_ONLINE' })
  const identity = {
    platform: target.platform,
    selfId: target.selfId,
    groupId: target.type === 'group' ? target.id : undefined,
  }
  if (!app.plugins.isEnabledFor(owner, identity))
    return new DeliveryError(target, {
      code: 'DELIVERY_BLOCKED',
      message: '请在该机器人和群组上启用通知中心',
    })
  if (app.getBot(target.platform, target.selfId)?.status !== 'online')
    return new DeliveryError(target, { code: 'NO_BOT_ONLINE' })
}

function compose(items: DeliveryView[]): Message {
  const message: Message = []
  for (const { message: item } of items) {
    if (message.length) message.push(seg.text('\n\n'))
    message.push(item.format === 'markdown' ? seg.markdown(item.body) : seg.text(item.body))
    if (item.image) message.push(seg.image(item.image))
    if (item.link) message.push(seg.button(item.button || '查看详情', { link: item.link }))
  }
  return message
}

/** 按批次领取投递。任务只存批次 ID，实际消息及重试状态属于通知记录。 */
export function deliveryQueue(ctx: Context<unknown>, app: App) {
  const db = ctx.db
  const active = new Set<Promise<void>>()
  const tasks = ctx.task<string>('deliver', (batch) => run(batch))
  const schedule = (batch: string, due: number) => tasks.schedule(batch, { key: batch, at: due })
  const owner = ctx.name
  function recover() {
    const interrupted = db
      .prepare("SELECT DISTINCT notice FROM notice_deliveries WHERE status='sending'")
      .all()
    if (interrupted.length)
      atomic(db, () => {
        db.prepare(
          "UPDATE notice_deliveries SET status='unknown',error='服务在发送中停止，请确认是否已送达' WHERE status='sending'",
        ).run()
        for (const row of interrupted) refresh(db, String(row.notice))
      })
    for (const row of db
      .prepare("SELECT batch,min(due) AS due FROM notice_deliveries WHERE status='pending' GROUP BY batch")
      .all()) {
      const key = String(row.batch)
      const job = tasks.get(key)
      if (!job || ['failed', 'succeeded'].includes(job.state)) schedule(key, Number(row.due))
      else if (job.state === 'cancelled') cancelBatch(key)
    }
  }
  function cancelBatch(batch: string) {
    const rows = db
      .prepare(
        "UPDATE notice_deliveries SET status='failed',error='投递任务已取消' WHERE batch=? AND status='pending' RETURNING notice",
      )
      .all(batch)
    for (const row of rows) refresh(db, String(row.notice))
  }
  async function send(batch: string) {
    const rows = db
      .prepare("SELECT * FROM notice_deliveries WHERE batch=? AND status='pending' ORDER BY id")
      .all(batch)
    const first = rows[0]
    if (!first) return
    const items = rows.map(delivery)
    const target = String(first.target)
    db.prepare(
      "UPDATE notice_deliveries SET status='sending', attempts=attempts+1 WHERE batch=? AND status='pending'",
    ).run(batch)
    let status: DeliveryStatus = 'sent'
    let receipt: string | null = null
    let error: string | null = null
    let retry = false
    try {
      const issue = deliveryIssue(app, owner, target)
      if (issue) throw issue
      const result = await ctx.send(target, compose(items))
      receipt = result.messageId
    } catch (cause) {
      if (cause instanceof DeliveryError) {
        status = cause.outcome === 'not_sent' ? 'failed' : cause.outcome
        error = cause.message
        receipt = cause.confirmedMessageIds?.join(', ') ?? null
        retry =
          status === 'failed' &&
          ['NO_BOT_ONLINE', 'RATE_LIMITED'].includes(cause.code) &&
          Number(first.retries) > 0
      } else {
        status = 'unknown'
        error = '发送未确认，请核对会话后重试'
        ctx.logger.warn({ batch }, '通知发送未确认')
      }
    }
    const next = retry ? randomUUID() : batch
    const due = retry ? Date.now() + Math.min(300000, 5000 * 2 ** Number(first.attempts)) : Number(first.due)
    atomic(db, () => {
      db.prepare(
        `UPDATE notice_deliveries SET status=?,receipt=?,error=?,batch=?,due=?,retries=retries-? WHERE batch=? AND status='sending'`,
      ).run(retry ? 'pending' : status, receipt, error, next, due, Number(retry), batch)
      for (const row of rows) refresh(db, String(row.notice))
    })
    if (retry && !ctx.lifecycleSignal.aborted) schedule(next, due)
  }
  function run(batch: string) {
    const work = send(batch)
    active.add(work)
    return work.finally(() => active.delete(work))
  }
  recover()
  ctx.interval('1m', () => {
    for (const row of db
      .prepare("SELECT DISTINCT batch FROM notice_deliveries WHERE status='pending' AND due<=?")
      .all(Date.now() - 60000)) {
      const batch = String(row.batch)
      const job = tasks.get(batch)
      if (job?.state === 'cancelled') cancelBatch(batch)
      else if (!job || ['failed', 'succeeded'].includes(job.state)) schedule(batch, Date.now())
    }
  })
  ctx.onDispose(async () => {
    await Promise.allSettled(active)
  })
  return {
    async dispatch(batches: Map<string, number>, background: boolean) {
      const immediate: string[] = []
      for (const [batch, due] of batches) {
        if (!background && due <= Date.now()) immediate.push(batch)
        else if (!tasks.get(batch)) schedule(batch, due)
      }
      for (const batch of immediate) {
        if (ctx.lifecycleSignal.aborted) break
        await run(batch)
      }
    },
    async retry(id: string, item: number, confirm: boolean) {
      const batch = randomUUID()
      atomic(db, () => {
        const row = db.prepare('SELECT status FROM notice_deliveries WHERE notice=? AND id=?').get(id, item)
        if (
          !row ||
          !(row.status === 'failed' || (confirm && (row.status === 'unknown' || row.status === 'partial')))
        )
          throw new NotificationError('只能重试失败项，送达情况不明时请先核对并确认', 409)
        db.prepare(
          "UPDATE notice_deliveries SET status='pending',batch=?,due=?,error=NULL,retries=0 WHERE id=?",
        ).run(batch, Date.now(), item)
        refresh(db, id)
      })
      await run(batch)
    },
  }
}
