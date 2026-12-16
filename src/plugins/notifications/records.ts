import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type {
  DeliveryView,
  Destination,
  HistoryPage,
  LogDetail,
  LogSummary,
  NotificationEvent,
  Preview,
  RoutingConfig,
  RoutingSnapshot,
  Rule,
} from './contracts.ts'
import { NotificationError } from './schema.ts'

export const migration = `CREATE TABLE notice_configs (revision INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, body TEXT NOT NULL);
 CREATE TABLE notice_state (rule TEXT PRIMARY KEY, value TEXT NOT NULL);
 CREATE TABLE notices (id TEXT PRIMARY KEY, time INTEGER NOT NULL, source TEXT NOT NULL, title TEXT NOT NULL, test INTEGER NOT NULL, fingerprint TEXT UNIQUE, trace TEXT NOT NULL, error TEXT, status TEXT NOT NULL);
 CREATE INDEX notices_recent ON notices(time DESC);
 CREATE INDEX notices_status ON notices(status,time DESC);
 CREATE TABLE notice_deliveries (id INTEGER PRIMARY KEY AUTOINCREMENT, notice TEXT NOT NULL REFERENCES notices(id) ON DELETE CASCADE, target TEXT NOT NULL, rule TEXT NOT NULL, bucket TEXT NOT NULL, fingerprint TEXT NOT NULL, created INTEGER NOT NULL, due INTEGER NOT NULL, batch TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, retries INTEGER NOT NULL, error TEXT, receipt TEXT, message TEXT NOT NULL);
 CREATE INDEX notice_delivery_parent ON notice_deliveries(notice);
 CREATE INDEX notice_delivery_bucket ON notice_deliveries(bucket,created);
 CREATE INDEX notice_delivery_duplicate ON notice_deliveries(bucket,fingerprint,created);
 CREATE INDEX notice_delivery_due ON notice_deliveries(status,due);
 CREATE INDEX notice_delivery_batch ON notice_deliveries(batch,status);`

export const rememberBindings = `CREATE TABLE notice_bound_credentials (id TEXT PRIMARY KEY);
 INSERT OR IGNORE INTO notice_bound_credentials(id)
 SELECT credential.value FROM notice_configs config, json_each(config.body, '$.sources') source, json_each(source.value, '$.credentials') credential;`

export function fingerprint(...values: unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}
export function atomic<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
export function snapshot(db: DatabaseSync, revision?: number): RoutingSnapshot {
  const row =
    revision === undefined
      ? db.prepare('SELECT * FROM notice_configs ORDER BY revision DESC LIMIT 1').get()
      : db.prepare('SELECT * FROM notice_configs WHERE revision=?').get(revision)
  if (row) return { revision: Number(row.revision), config: JSON.parse(String(row.body)) }
  if (revision !== undefined) throw new NotificationError('配置版本不存在', 404)
  return { revision: 0, config: { legacy: true, sources: [], rules: [], groups: [], templates: [] } }
}
export function save(db: DatabaseSync, { config, revision }: RoutingSnapshot) {
  return atomic(db, () => {
    const previous = snapshot(db)
    if (revision !== previous.revision) throw new NotificationError('配置已在其他页面更新，请刷新后重试', 409)
    const result = db
      .prepare('INSERT INTO notice_configs(time,body) VALUES (?,?)')
      .run(Date.now(), JSON.stringify(config))
    db.prepare('DELETE FROM notice_configs WHERE revision <= ?').run(Number(result.lastInsertRowid) - 30)
    const remember = db.prepare('INSERT OR IGNORE INTO notice_bound_credentials(id) VALUES(?)')
    for (const source of config.sources) for (const id of source.credentials) remember.run(id)
    for (const before of previous.config.rules) {
      const next = config.rules.find((rule) => rule.id === before.id)
      if (!next || next.script !== before.script || next.action !== before.action)
        db.prepare('DELETE FROM notice_state WHERE rule=?').run(before.id)
    }
    return { revision: Number(result.lastInsertRowid), config }
  })
}
export function cleanup(db: DatabaseSync) {
  db.prepare(
    `DELETE FROM notices WHERE status!='pending' AND (time < ? OR id IN (SELECT id FROM notices WHERE status!='pending' ORDER BY time DESC LIMIT -1 OFFSET 10000))`,
  ).run(Date.now() - 30 * 86400000)
}

type Row = Record<string, SQLOutputValue>
export function delivery(row: Row): DeliveryView {
  return {
    id: Number(row.id),
    ruleId: String(row.bucket).split(':')[0] ?? '',
    rule: String(row.rule),
    target: String(row.target),
    due: Number(row.due),
    attempts: Number(row.attempts),
    status: row.status as DeliveryView['status'],
    message: JSON.parse(String(row.message)),
    error: row.error === null ? undefined : String(row.error),
    receipt: row.receipt === null ? undefined : String(row.receipt),
  }
}
const counts = `SELECT n.*,count(d.id) FILTER(WHERE d.status='sent') delivered,count(d.id) FILTER(WHERE d.status IN ('failed','unknown','partial')) failed,count(d.id) FILTER(WHERE d.status IN ('pending','sending')) pending FROM notices n LEFT JOIN notice_deliveries d ON d.notice=n.id`
function summary(row: Row): LogSummary {
  return {
    id: String(row.id),
    title: String(row.title),
    time: Number(row.time),
    test: Boolean(row.test),
    source: String(row.source),
    status: row.status as LogSummary['status'],
    delivered: Number(row.delivered),
    failed: Number(row.failed),
    pending: Number(row.pending),
  }
}
export function detail(db: DatabaseSync, id: string): LogDetail {
  const row = db.prepare(`${counts} WHERE n.id=? GROUP BY n.id`).get(id)
  if (!row) throw new NotificationError('通知记录不存在', 404)
  return {
    ...summary(row),
    trace: JSON.parse(String(row.trace)),
    error: row.error === null ? undefined : String(row.error),
    deliveries: db
      .prepare('SELECT * FROM notice_deliveries WHERE notice=? ORDER BY id')
      .all(id)
      .map(delivery),
  }
}
export function history(db: DatabaseSync, status: string, q: string, offset: number): HistoryPage {
  const where = ` WHERE (?='' OR n.status=?) AND (?='' OR instr(lower(n.title),lower(?)) OR instr(lower(n.source),lower(?)))`
  const params = [status, status, q, q, q]
  const items = db
    .prepare(`WITH page AS (SELECT n.id FROM notices n ${where} ORDER BY n.time DESC,n.rowid DESC LIMIT 20 OFFSET ?)
       ${counts} WHERE n.id IN (SELECT id FROM page) GROUP BY n.id ORDER BY n.time DESC,n.rowid DESC`)
    .all(...params, offset)
    .map(summary)
  const total = Number(db.prepare(`SELECT count(*) AS total FROM notices n${where}`).get(...params)?.total)
  const stats = db
    .prepare('SELECT status,count(*) AS total FROM notices WHERE time>=? AND test=0 GROUP BY status')
    .all(Date.now() - 86400000)
  return { items, total, counts: Object.fromEntries(stats.map((row) => [row.status, Number(row.total)])) }
}
export function refresh(db: DatabaseSync, id: string) {
  const row = db.prepare(`${counts} WHERE n.id=? GROUP BY n.id`).get(id)
  if (!row) return
  const { pending, delivered, failed } = summary(row)
  const status = pending ? 'pending' : failed ? (delivered ? 'partial' : 'failed') : 'sent'
  db.prepare('UPDATE notices SET status=? WHERE id=?').run(status, id)
}
function bucket(event: NotificationEvent, item: Destination, policy: Rule['policy']) {
  return `${item.ruleId}:${fingerprint(event.source, item.target, policy?.batch, policy?.digest, policy?.quiet, policy?.retries)}`
}
function hash(item: Destination) {
  return fingerprint(item.message)
}
export function applyPolicy(db: DatabaseSync, preview: Preview, config: RoutingConfig) {
  const now = Date.parse(preview.event.time)
  for (const item of preview.destinations) {
    const policy = config.rules.find((r) => r.id === item.ruleId)?.policy
    if (!policy) continue
    const key = bucket(preview.event, item, policy)
    item.due = existingBatch(db, key, item, policy, now)?.due ?? item.due
    if (
      policy.dedup &&
      db
        .prepare(
          `SELECT 1 FROM notice_deliveries WHERE bucket=? AND fingerprint=? AND created>? AND status NOT IN ('suppressed','failed') LIMIT 1`,
        )
        .get(key, hash(item), now - policy.dedup * 1000)
    )
      item.suppressed = '重复消息'
    if (policy.limit) {
      const row = db
        .prepare(
          `SELECT count(*) AS total FROM notice_deliveries WHERE bucket=? AND created>? AND status!='suppressed'`,
        )
        .get(key, now - (policy.window ?? 60) * 1000)
      if (Number(row?.total) >= policy.limit) item.suppressed = '已达到通知频率上限'
    }
  }
}
function existingBatch(
  db: DatabaseSync,
  bucket: string,
  dest: Destination,
  policy: Rule['policy'],
  now: number,
) {
  if (policy?.batch || policy?.digest) {
    const next = db
      .prepare(
        `SELECT batch,due FROM notice_deliveries WHERE bucket=? AND status='pending' AND attempts=0 AND due>?
          GROUP BY batch,due HAVING count(*)<50 AND sum(length(message))+?<=20000 ORDER BY due LIMIT 1`,
      )
      .get(bucket, now, JSON.stringify(dest.message).length)
    if (next) return { id: String(next.batch), due: Number(next.due) }
  }
}
export function record(
  db: DatabaseSync,
  preview: Preview,
  states: Map<string, string>,
  config: RoutingConfig,
  key: string | null,
  test: boolean,
) {
  const { event, trace, destinations, error } = preview
  const time = Date.parse(event.time)
  const id = randomUUID()
  const status = error
    ? 'failed'
    : destinations.some((d) => !d.suppressed)
      ? 'pending'
      : destinations.length
        ? 'suppressed'
        : trace.some((t) => t.result === 'ignore')
          ? 'ignored'
          : 'unmatched'
  db.prepare('INSERT INTO notices VALUES(?,?,?,?,?,?,?,?,?)').run(
    id,
    time,
    event.sourceName,
    event.title || event.content.slice(0, 120),
    Number(test),
    key,
    JSON.stringify(trace),
    error ?? null,
    status,
  )
  if (!test)
    for (const [rule, value] of states)
      db.prepare('INSERT OR REPLACE INTO notice_state VALUES(?,?)').run(rule, value)
  const batches = new Map<string, number>()
  for (const item of destinations) {
    const policy = config.rules.find((r) => r.id === item.ruleId)?.policy
    const group = test ? id : bucket(event, item, policy)
    const batch = test ? randomUUID() : (existingBatch(db, group, item, policy, time)?.id ?? randomUUID())
    const due = test ? time : item.due
    db.prepare(
      `INSERT INTO notice_deliveries(notice,target,rule,bucket,fingerprint,created,due,batch,status,retries,error,message) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      item.target,
      item.rule,
      group,
      hash(item),
      time,
      due,
      batch,
      item.suppressed ? 'suppressed' : 'pending',
      test ? 0 : (policy?.retries ?? 0),
      item.suppressed ?? null,
      JSON.stringify(item.message),
    )
    if (!item.suppressed) batches.set(batch, due)
  }
  return { id, batches }
}
