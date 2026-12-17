import { createHmac, randomUUID } from 'node:crypto'
import { definePlugin, type NotificationService, plainText } from '@asabot/core'
import { createTestApp } from '@asabot/core/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  LogDetail,
  Preview,
  RoutingConfig,
  Rule,
  Source,
} from '../src/plugins/notifications/contracts.ts'

const plugin = 'notifications'
const target = 'virtual:10000:group:alerts'
const other = 'virtual:10000:private:ops'
const base: Rule = {
  name: '告警',
  id: 'alerts',
  enabled: true,
  mode: 'all',
  conditions: [],
  action: 'send',
  stop: true,
  groups: [],
  targets: [target],
}
const empty: RoutingConfig = { rules: [], sources: [], templates: [], groups: [] }
const disposers: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
})
async function fixture() {
  let api: NotificationService | undefined
  const caller = definePlugin({
    name: 'monitor',
    inject: ['notifications'],
    setup(ctx) {
      api = ctx.inject('notifications')
    },
  })
  const t = await createTestApp({
    plugins: [caller],
    config: { server: { port: 0, panelPassword: randomUUID() } },
  })
  disposers.push(t.dispose)
  function panel(path: string, body?: unknown, method = body ? 'POST' : 'GET') {
    const routes = t.app.getPanelRoute(plugin)
    if (!routes) throw new Error(t.app.plugins.get(plugin)?.error)
    return routes.request(path, {
      method,
      body: body ? JSON.stringify(body) : undefined,
      headers: { 'content-type': 'application/json' },
    })
  }
  async function configure(config: RoutingConfig, revision = 0) {
    const response = await panel('/config', { revision, config }, 'PUT')
    expect(response.status, await response.text()).toBe(200)
  }
  function credential(label: string) {
    const value = randomUUID()
    return { ...t.app.storage.credentials.create(plugin, 'webhook', label, value), value }
  }
  const origin = `http://127.0.0.1:${t.app.server?.address()?.port}`
  function post(path: string, body: unknown, headers: Record<string, string>) {
    return fetch(origin + path, { method: 'POST', body: JSON.stringify(body), headers })
  }
  function publish(content: string, key?: string) {
    if (!api) throw new Error('missing service')
    return api.publish({ content, key })
  }
  return { t, panel, configure, publish, post, credential, sends: t.mock.bot.sends }
}

describe('通知中心', () => {
  it('requires an enabled source and its current credential, and only sends to matched targets', async () => {
    const { credential, configure, post, sends } = await fixture()
    const token = credential('current')
    const source: Source = {
      id: 'custom',
      name: '自定义',
      credentials: [token.id],
      enabled: true,
      preset: 'json',
      mapping: { content: '0.消息' },
    }
    const send = () =>
      post('/api/notifications/custom', [{ 消息: 'hello' }], { Authorization: `Bearer ${token.value}` })
    expect((await send()).status).toBe(404)
    await configure({ ...empty, sources: [source] })
    expect(await (await send()).json()).toMatchObject({ status: 'unmatched', pending: 0, delivered: 0 })
    const config = { ...empty, sources: [source], rules: [base] }
    await configure(config, 1)
    expect((await send()).status).toBe(202)
    await vi.waitFor(() => expect(sends).toHaveLength(1))
    expect(sends[0]?.target).toBe('alerts')
    await configure({ ...config, sources: [{ ...source, credentials: [credential('new').id] }] }, 2)
    expect((await send()).status).toBe(401)
    await configure({ ...config, sources: [{ ...source, enabled: false }] }, 3)
    expect((await send()).status).toBe(404)
    await configure(empty, 4)
    expect((await send()).status).toBe(404)
    expect(sends).toHaveLength(1)
  })
  it('normalizes monitoring alerts, renders variants and previews delays without mutating delivery state', async () => {
    const { credential, configure, panel, sends } = await fixture()
    const sources: Source[] = (['grafana', 'kuma'] as const).map((preset) => ({
      id: preset,
      name: preset,
      credentials: [credential(preset).id],
      enabled: true,
      preset,
      mapping: {},
    }))
    const config: RoutingConfig = {
      ...empty,
      sources,
      templates: [
        {
          id: 'details',
          name: '告警摘要',
          body: '{{title}}',
          format: 'markdown',
          variants: { virtual: '{{category}} · {{content}}' },
        },
      ],
      rules: [
        {
          ...base,
          template: 'details',
          policy: { digest: '10:00', quiet: '09:00-11:00' },
          conditions: [
            {
              mode: 'any',
              items: [
                { field: 'title', op: 'regex', value: '^CPU' },
                { field: 'tags', op: 'all', value: '服务,critical' },
              ],
            },
          ],
        },
      ],
    }
    await configure(config)
    const payload = {
      status: 'firing',
      title: 'CPU',
      message: '满载',
      commonLabels: { severity: 'critical', alertname: '服务' },
    }
    const preview: Preview = await (await panel('/preview', { source: 'grafana', payload })).json()
    expect(preview.event.level).toBe('critical')
    expect(preview.destinations[0]?.message).toMatchObject({ body: 'firing · 满载', format: 'markdown' })
    expect(new Date(preview.destinations[0]?.due ?? 0).getHours()).toBe(11)
    const up: Preview = await (
      await panel('/preview', {
        source: 'kuma',
        payload: { monitor: { name: '主页' }, msg: '已恢复', heartbeat: { status: 1 } },
      })
    ).json()
    expect(up.event).toMatchObject({ title: '主页', category: 'up', level: 'info' })
    expect(up.destinations).toHaveLength(0)
    expect((await (await panel('/records')).json()).total).toBe(0)
    const test = { source: 'grafana', payload, revision: 1, targets: [other] }
    expect((await panel('/test', test)).status).toBe(409)
    expect(sends).toHaveLength(0)
    expect((await panel('/test', { ...test, targets: [target] })).status).toBe(200)
    expect(sends).toHaveLength(1)
  })
  it('retries offline destinations after the account comes back and does not count test sends toward the rate limit', async () => {
    const { t, configure, panel, publish, sends } = await fixture()
    await configure({ ...empty, rules: [{ ...base, policy: { limit: 1, window: 300, retries: 1 } }] })
    expect(
      (
        await panel('/test', {
          source: 'plugin:monitor',
          payload: { content: 'trial' },
          revision: 1,
          targets: [target],
        })
      ).status,
    ).toBe(200)
    t.app.unregisterBot(t.mock.bot)
    const result = await publish('first')
    expect(result.pending).toBe(1)
    expect((await publish('second')).status).toBe('suppressed')
    t.app.registerBot(t.mock.bot)
    await vi.waitFor(() => expect(sends).toHaveLength(2), { timeout: 7500 })
    const record: LogDetail = await (await panel(`/records/${result.id}`)).json()
    expect(record.deliveries[0]).toMatchObject({ status: 'sent', attempts: 2 })
  }, 10000)
  it('serves Gotify only at the configured source while the notification plugin is active', async () => {
    const { t, credential, configure, post, sends } = await fixture()
    const token = credential('gotify')
    await configure({
      ...empty,
      sources: [
        { name: '监控', id: 'ops', preset: 'gotify', credentials: [token.id], enabled: true, mapping: {} },
      ],
      rules: [base],
    })
    const body = { title: '完成', message: 'ok', priority: 8 }
    const headers = { 'X-Gotify-Key': token.value }
    const path = '/api/notifications/ops'
    for (const url of [
      '/plugins/webhook-inbox/notify',
      '/plugins/webhook-inbox/gotify',
      '/plugins/webhook-inbox/in/ops',
      '/plugins/notifications/ops',
    ])
      expect((await post(url, body, headers)).status).toBe(404)
    expect((await post(path, body, {})).status).toBe(401)
    expect((await post(path, body, headers)).status).toBe(202)
    await vi.waitFor(() => expect(sends).toHaveLength(1))
    expect(plainText(sends[0]?.message ?? [])).toBe('【完成】\nok')
    await t.app.plugins.disable(plugin)
    expect((await post(path, body, headers)).status).toBe(404)
    await t.app.plugins.enable(plugin)
    expect((await post(`${path}?token=${token.value}`, body, {})).status).toBe(202)
    await vi.waitFor(() => expect(sends).toHaveLength(2))
  })
  it('routes verified credentials and mapped fields, persists config and deduplicates identical destinations and requests', async () => {
    const { t, credential, post, configure, panel, sends } = await fixture()
    const a = credential('ali'),
      b = credential('other'),
      unbound = credential('outside')
    const source: Source = {
      name: '监控',
      id: 'server',
      preset: 'json',
      credentials: [a.id, b.id],
      enabled: true,
      mapping: { content: 'alert.message', category: 'alert.name' },
    }
    const config: RoutingConfig = {
      ...empty,
      sources: [source],
      groups: [{ id: 'ops', name: '运维', targets: [target, other] }],
      templates: [
        {
          id: 'heading',
          name: '标题',
          body: '{{content}}',
          variants: { virtual: '{{category}} · {{content}}' },
          format: 'text',
        },
      ],
      rules: [
        {
          ...base,
          template: 'heading',
          stop: false,
          conditions: [
            {
              mode: 'all',
              items: [
                { field: 'credentialId', op: 'eq', value: a.id },
                { field: 'category', op: 'eq', value: 'disk' },
                { field: 'data', path: 'alert.usage', op: 'gte', value: '80' },
              ],
            },
          ],
        },
        { ...base, name: '其他', id: 'more', targets: [], groups: ['ops'] },
      ],
    }
    await configure(config)
    expect((await panel('/config', { config, revision: 0 }, 'PUT')).status).toBe(409)
    await t.app.plugins.reload(plugin)
    const body = { alert: { message: 'full', name: 'disk', usage: 91 } }
    const send = (value: string) =>
      post('/api/notifications/server', body, {
        Authorization: `Bearer ${value}`,
        'Idempotency-Key': 'event1',
      })
    expect((await send(unbound.value)).status).toBe(401)
    const [first, again] = await Promise.all([send(a.value), send(a.value)])
    expect((await first.json()).id).toBe((await again.json()).id)
    await vi.waitFor(() => expect(sends).toHaveLength(2))
    expect(plainText(sends[0]?.message ?? [])).toBe('disk · full')
    await send(b.value)
    await vi.waitFor(() => expect(sends).toHaveLength(4))
    expect(plainText(sends[2]?.message ?? [])).toBe('full')
  })
  it('checks signed GitHub events before routing, without delivering a ping', async () => {
    const { post, credential, configure, sends } = await fixture()
    const token = credential('repo')
    await configure({
      ...empty,
      sources: [
        { name: 'Repo', id: 'repo', preset: 'github', credentials: [token.id], enabled: true, mapping: {} },
      ],
      rules: [base],
    })
    const body = { repository: { full_name: 'my/repo' }, release: { name: 'beta', body: 'hello' } }
    const sign = `sha256=${createHmac('sha256', token.value).update(JSON.stringify(body)).digest('hex')}`
    const send = (type: string, signature: string) =>
      post('/api/notifications/repo', body, { 'x-github-event': type, 'x-hub-signature-256': signature })
    expect((await send('release', 'invalid')).status).toBe(401)
    expect((await send('ping', sign)).status).toBe(200)
    expect(sends).toHaveLength(0)
    expect((await send('release', sign)).status).toBe(202)
    await vi.waitFor(() => expect(sends).toHaveLength(1))
  })
  it('isolates scripts and preview state, binds plugin identity, and stops on script errors', async () => {
    const { configure, publish, panel, sends } = await fixture()
    const script =
      'export default function route(event, state) { state.n=(state.n??0)+1; return {content:[event.source,typeof process,typeof fetch,state.n].join(" "),targets:["私聊"]} }'
    const config: RoutingConfig = {
      ...empty,
      groups: [{ name: '私聊', id: 'dm', targets: [other] }],
      rules: [{ ...base, action: 'script', script }],
    }
    await configure(config)
    const preview: Preview = await (
      await panel('/preview', { source: 'plugin:monitor', payload: { content: 'ok' } })
    ).json()
    expect(preview.destinations[0]?.message.body).toBe('plugin:monitor undefined undefined 1')
    expect(sends).toHaveLength(0)
    await publish('first')
    await publish('second')
    expect(sends.map((s) => plainText(s.message))).toEqual([
      'plugin:monitor undefined undefined 1',
      'plugin:monitor undefined undefined 2',
    ])
    expect(sends[0]?.target).toBe('ops')
    await configure({ ...config, rules: [{ ...base, action: 'script', script: 'while (true) {}' }] }, 1)
    const stuck = await publish('stuck')
    expect(stuck.status).toBe('failed')
    expect((await (await panel(`/records/${stuck.id}`)).json()).error).toContain('脚本执行超时')
    const invalid = await panel(
      '/config',
      { revision: 2, config: { ...config, rules: [{ ...base, action: 'script', script: 'return {' }] } },
      'PUT',
    )
    expect(invalid.status).toBe(400)
    expect((await invalid.json()).error.message).toContain('脚本语法错误')
    expect(sends).toHaveLength(2)
  })
  it('records unmatched, ignored and suppressed messages and retries only failed deliveries', async () => {
    const { configure, publish, panel, sends, t } = await fixture()
    expect((await publish('unmatched')).status).toBe('unmatched')
    await configure({ ...empty, rules: [{ ...base, action: 'ignore' }] })
    expect((await publish('ignore')).status).toBe('ignored')
    t.app.plugins.setGroupEnabled(plugin, target, false)
    await configure({ ...empty, rules: [{ ...base, targets: [target, other], policy: { dedup: 60 } }] }, 1)
    const result = await publish('hello')
    expect(result).toMatchObject({ status: 'partial', delivered: 1, failed: 1 })
    const log: LogDetail = await (await panel(`/records/${result.id}`)).json()
    t.app.plugins.setGroupEnabled(plugin, target, true)
    const retry = () => panel(`/records/${result.id}/retry`, { item: log.deliveries[0]?.id, confirm: false })
    expect((await (await retry()).json()).status).toBe('sent')
    expect((await retry()).status).toBe(409)
    expect((await publish('hello')).status).toBe('suppressed')
    expect(sends.map((s) => s.target)).toEqual(['ops', 'alerts'])
  })
  it('combines pending deliveries across reload into one message', async () => {
    const { t, configure, publish, sends } = await fixture()
    await configure({ ...empty, rules: [{ ...base, policy: { batch: 1 } }] })
    expect((await publish('a')).pending).toBe(1)
    await t.app.plugins.reload(plugin)
    expect((await publish('b')).pending).toBe(1)
    await vi.waitFor(() => expect(sends).toHaveLength(1), { timeout: 3500 })
    expect(plainText(sends[0]?.message ?? [])).toBe('a\n\nb')
  })
})
