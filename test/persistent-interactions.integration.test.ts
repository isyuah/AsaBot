import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pino from 'pino'
import { describe, expect, it, vi } from 'vitest'
import type { QQClient } from '../src/adapters/qq-claw/client.ts'
import { QQInteractions } from '../src/adapters/qq-claw/interactions.ts'
import { TelegramBotImpl } from '../src/adapters/telegram/bot.ts'
import type { TelegramClient } from '../src/adapters/telegram/client.ts'
import { VirtualAdapter } from '../src/adapters/virtual/index.ts'
import {
  type AdapterHost,
  configSchema,
  createApp,
  definePlugin,
  type InteractionCard,
  type InteractionInput,
  type PersistentInteractionEvent,
  type PersistentInteractionHandle,
  plainText,
  type Session,
} from '../src/index.ts'
import { createTestApp } from '../src/testing/index.ts'

async function startWithDataDir(
  dataDir: string,
  plugins: ReturnType<typeof definePlugin>[],
  capabilities: { actions: string[] } = { actions: ['sendPrivate', 'sendGroup', 'interaction.cards'] },
) {
  const config = configSchema.parse({
    dataDir,
    connections: [],
    pluginLoader: { hotReload: false, dirs: [] },
  })
  const app = createApp(config, { logger: pino({ level: 'silent' }) })
  const mock = new VirtualAdapter(app, { capabilities })
  app.useAdapter(mock)
  for (const plugin of plugins) app.plugins.register(plugin)
  await app.start()
  await app.whenIdle()
  return { app, mock }
}

describe('persistent interactions', () => {
  it('survives process restart for approval workflows, enforces allowedUsers and deduplicates replays', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'asabot-persist-ui-'))
    const events: PersistentInteractionEvent<{ orderId: string }>[] = []
    let createdId = ''
    let createdMessageId = ''

    const makePlugin = () =>
      definePlugin({
        name: 'approval-plugin',
        defaultOnNewBots: true,
        setup(ctx) {
          const approval = ctx.interaction<{ orderId: string }>('deploy', async (event, ic) => {
            events.push(event)
            if (event.type === 'submit') {
              await ic.send(
                event.value
                  ? `订单 ${event.payload.orderId} 已批准（审批人 ${event.actor.userId}）`
                  : `订单 ${event.payload.orderId} 已驳回`,
              )
            }
          })
          ctx.command('approve <orderId:string>').action(async ({ session, args }) => {
            const record = await approval.confirm({
              session,
              allowedUsers: ['approver'],
              title: '发布审批',
              prompt: `确认发布 ${args.orderId}？`,
              payload: { orderId: args.orderId },
              timeout: '24h',
            })
            createdId = record.id
            createdMessageId = record.messageId ?? ''
          })
        },
      })

    try {
      const first = await startWithDataDir(dataDir, [makePlugin()])
      await first.mock.receive('/approve ORD-9', { user: '20', group: '10' })
      expect(createdId).toMatch(/^asabot-/)
      expect(createdMessageId).toBe(`virtual-ui:${createdId}`)
      // 停机不能取消或销毁持久交互
      await first.app.stop()
      expect(events).toHaveLength(0)

      // 模拟进程重启
      const second = await startWithDataDir(dataDir, [makePlugin()])
      try {
        const baseInput = {
          interactionId: createdId,
          version: 0,
          action: 'yes',
          target: { platform: 'virtual', selfId: '10000', type: 'group' as const, id: '10' },
          messageId: createdMessageId,
        }
        // 非授权用户点击被忽略，交互保持 active
        expect(
          second.app.interaction({
            ...baseInput,
            actor: { platform: 'virtual', selfId: '10000', userId: 'stranger' },
            eventId: 'evt-stranger',
          }),
        ).toBe('handled')
        await second.app.whenIdle()
        expect(events).toHaveLength(0)

        // 授权用户点击批准
        const approveEventId = 'evt-approve-1'
        expect(
          second.app.interaction({
            ...baseInput,
            actor: { platform: 'virtual', selfId: '10000', userId: 'approver' },
            eventId: approveEventId,
          }),
        ).toBe('handled')
        await second.app.whenIdle()
        expect(events).toHaveLength(1)
        expect(events[0]).toMatchObject({
          type: 'submit',
          value: true,
          payload: { orderId: 'ORD-9' },
          actor: { userId: 'approver' },
        })
        expect(second.mock.bot.sends.map((s) => plainText(s.message))).toContain(
          '订单 ORD-9 已批准（审批人 approver）',
        )
        expect(second.mock.bot.actions.some((a) => a.action === 'interaction.close')).toBe(true)

        // 完成后再次点击或重放返回 stale，且不重复触发
        expect(
          second.app.interaction({
            ...baseInput,
            actor: { platform: 'virtual', selfId: '10000', userId: 'approver' },
            eventId: approveEventId,
          }),
        ).toBe('stale')
        expect(events).toHaveLength(1)
      } finally {
        await second.app.stop()
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('persists long-lived poll votes across restarts, supports text vote change and explicit close', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'asabot-persist-poll-'))
    const events: PersistentInteractionEvent<{ topic: string }>[] = []
    let pollHandle: PersistentInteractionHandle<{ topic: string }> | undefined
    let pollId = ''
    let pollCode = ''

    const makePlugin = () =>
      definePlugin({
        name: 'poll-plugin',
        defaultOnNewBots: true,
        setup(ctx) {
          pollHandle = ctx.interaction<{ topic: string }>('lunch', (event) => {
            events.push(event)
          })
          ctx.command('startpoll').action(async ({ session }) => {
            const record = await pollHandle?.poll({
              session,
              title: '团建地点',
              options: [
                { id: 'park', label: '公园', value: 'park' },
                { id: 'cafe', label: '咖啡馆', value: 'cafe' },
              ],
              allowChange: true,
              timeout: '7d',
              payload: { topic: 'outing' },
            })
            if (record) {
              pollId = record.id
              pollCode = record.code ?? ''
            }
          })
        },
      })

    try {
      const first = await startWithDataDir(dataDir, [makePlugin()])
      await first.mock.receive('/startpoll', { user: '20', group: '10' })
      expect(pollId).toMatch(/^asabot-/)
      expect(pollCode).toHaveLength(8)
      // 7 天有效期不被默认 maxPromptTimeout（10m）截断
      const created = pollHandle?.get(pollId)
      expect((created?.endsAt ?? 0) - (created?.createdAt ?? 0)).toBeGreaterThan(6 * 24 * 60 * 60_000)

      // 重启前用户 21 通过按钮投 1 号
      first.app.interaction({
        interactionId: pollId,
        version: 0,
        action: 'vote',
        data: ['park'],
        actor: { platform: 'virtual', selfId: '10000', userId: '21' },
        target: { platform: 'virtual', selfId: '10000', type: 'group', id: '10' },
        messageId: `virtual-ui:${pollId}`,
        eventId: 'vote-before-restart',
      })
      await first.app.whenIdle()
      await first.app.stop()

      // 重启后验证选票仍在，并接受改票与新票
      const second = await startWithDataDir(dataDir, [makePlugin()])
      try {
        expect(pollHandle?.snapshot(pollId)?.counts).toEqual([
          { id: 'park', label: '公园', count: 1 },
          { id: 'cafe', label: '咖啡馆', count: 0 },
        ])
        // 用户 21 用文本投票码改投 2 号
        await second.mock.receive(`投票 ${pollCode} 2`, { user: '21', group: '10' })
        // 用户 22 用原生按钮投 1 号
        second.app.interaction({
          interactionId: pollId,
          version: 0,
          action: 'vote',
          data: ['park'],
          actor: { platform: 'virtual', selfId: '10000', userId: '22' },
          target: { platform: 'virtual', selfId: '10000', type: 'group', id: '10' },
          messageId: `virtual-ui:${pollId}`,
          eventId: 'vote-after-restart',
        })
        await second.app.whenIdle()

        const closed = await pollHandle?.close(pollId)
        expect(closed?.state).toBe('completed')
        expect(closed?.poll?.closed).toBe(true)
        expect(closed?.poll?.counts).toEqual([
          { id: 'park', label: '公园', count: 1 },
          { id: 'cafe', label: '咖啡馆', count: 1 },
        ])
        const closeEvent = events.find((e) => e.type === 'close')
        expect(closeEvent).toMatchObject({
          type: 'close',
          reason: 'closed',
          payload: { topic: 'outing' },
        })
        expect(second.mock.bot.actions.some((a) => a.action === 'interaction.update')).toBe(true)
      } finally {
        await second.app.stop()
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('persists multi-level menu navigation across restart and supports handler context.update()', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'asabot-persist-menu-'))
    const submitted: unknown[] = []
    let menuId = ''
    let stepFlowId = ''

    const makePlugin = () =>
      definePlugin({
        name: 'menu-step-plugin',
        defaultOnNewBots: true,
        setup(ctx) {
          const menu = ctx.interaction('menu-flow', (event) => {
            if (event.type === 'submit') submitted.push(event.value)
          })
          const twoStep = ctx.interaction<{ step: number }>('two-step', async (event, ic) => {
            if (event.type !== 'submit') return
            if (event.interaction.version === 0 && event.value === true) {
              await ic.update({
                kind: 'confirm',
                title: '二次确认',
                prompt: '请再次确认执行不可逆操作',
              })
              return
            }
            submitted.push({ version: event.interaction.version, value: event.value })
          })
          ctx.command('openmenu').action(async ({ session }) => {
            const record = await menu.menu({
              session,
              title: '系统设置',
              items: [
                {
                  id: 'ops',
                  label: '运维',
                  value: undefined,
                  children: [{ id: 'restart', label: '重启服务', value: 'ops.restart' }],
                },
              ],
            })
            menuId = record.id
          })
          ctx.command('twostep').action(async ({ session }) => {
            const record = await twoStep.confirm({
              session,
              title: '初次确认',
              payload: { step: 1 },
            })
            stepFlowId = record.id
          })
        },
      })

    try {
      const first = await startWithDataDir(dataDir, [makePlugin()])
      await first.mock.receive('/openmenu', { user: '20', group: '10' })
      // 进入子菜单「运维」（version 0 -> 1）
      first.app.interaction({
        interactionId: menuId,
        version: 0,
        action: 'select',
        data: 'ops',
        actor: { platform: 'virtual', selfId: '10000', userId: '20' },
        target: { platform: 'virtual', selfId: '10000', type: 'group', id: '10' },
        messageId: `virtual-ui:${menuId}`,
        eventId: 'menu-enter-ops',
      })
      await first.app.whenIdle()
      await first.app.stop()

      // 重启后直接在第 2 层点击叶子节点（version = 1）
      const second = await startWithDataDir(dataDir, [makePlugin()])
      try {
        second.app.interaction({
          interactionId: menuId,
          version: 1,
          action: 'select',
          data: 'restart',
          actor: { platform: 'virtual', selfId: '10000', userId: '20' },
          target: { platform: 'virtual', selfId: '10000', type: 'group', id: '10' },
          messageId: `virtual-ui:${menuId}`,
          eventId: 'menu-pick-restart',
        })
        await second.app.whenIdle()
        expect(submitted).toContainEqual({ value: 'ops.restart', path: ['运维', '重启服务'] })

        // 测试 handler 内 context.update() 多步流转
        await second.mock.receive('/twostep', { user: '20', group: '10' })
        second.app.interaction({
          interactionId: stepFlowId,
          version: 0,
          action: 'yes',
          actor: { platform: 'virtual', selfId: '10000', userId: '20' },
          target: { platform: 'virtual', selfId: '10000', type: 'group', id: '10' },
          messageId: `virtual-ui:${stepFlowId}`,
          eventId: 'step-1',
        })
        await second.app.whenIdle()
        second.app.interaction({
          interactionId: stepFlowId,
          version: 1,
          action: 'yes',
          actor: { platform: 'virtual', selfId: '10000', userId: '20' },
          target: { platform: 'virtual', selfId: '10000', type: 'group', id: '10' },
          messageId: `virtual-ui:${stepFlowId}`,
          eventId: 'step-2',
        })
        await second.app.whenIdle()
        expect(submitted).toContainEqual({ version: 1, value: true })
      } finally {
        await second.app.stop()
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('settles interactions that expired while stopped and preserves them across plugin reloads', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'asabot-persist-expire-'))
    const closedReasons: string[] = []
    let expireId = ''
    let handleRef: PersistentInteractionHandle | undefined

    const makePlugin = () =>
      definePlugin({
        name: 'expire-reload-plugin',
        defaultOnNewBots: true,
        setup(ctx) {
          handleRef = ctx.interaction('watch', (event) => {
            if (event.type === 'close') closedReasons.push(`${event.interaction.id}:${event.reason}`)
            if (event.type === 'submit')
              closedReasons.push(`${event.interaction.id}:submit:${String(event.value)}`)
          })
          ctx.command('mk <ms:number>').action(async ({ session, args }) => {
            const record = await handleRef?.confirm({
              session,
              title: '限时审批',
              timeout: args.ms,
            })
            if (record) expireId = record.id
          })
        },
      })

    try {
      const first = await startWithDataDir(dataDir, [makePlugin()])
      await first.mock.receive('/mk 80', { user: '20', group: '10' })
      const shortId = expireId
      await first.mock.receive('/mk 60000', { user: '20', group: '10' })
      const longId = expireId
      await first.app.stop()

      // 等待短超时交互在停机期间过期
      await new Promise((resolve) => setTimeout(resolve, 120))

      const second = await startWithDataDir(dataDir, [makePlugin()])
      try {
        await vi.waitFor(() => expect(closedReasons).toContain(`${shortId}:expired`))
        expect(handleRef?.get(shortId)?.state).toBe('expired')
        expect(handleRef?.get(longId)?.state).toBe('active')

        // 重载插件不应销毁持久交互
        await second.app.plugins.reload('expire-reload-plugin')
        expect(handleRef?.get(longId)?.state).toBe('active')
        second.app.interaction({
          interactionId: longId,
          version: 0,
          action: 'no',
          actor: { platform: 'virtual', selfId: '10000', userId: '20' },
          target: { platform: 'virtual', selfId: '10000', type: 'group', id: '10' },
          messageId: `virtual-ui:${longId}`,
          eventId: 'after-reload',
        })
        await second.app.whenIdle()
        expect(closedReasons).toContain(`${longId}:submit:false`)
      } finally {
        await second.app.stop()
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('continues a text-mode persistent form across restarts and rejects non-serializable payloads', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'asabot-persist-form-'))
    const submitted: unknown[] = []
    let handleRef: PersistentInteractionHandle | undefined

    const makePlugin = () =>
      definePlugin({
        name: 'text-form-plugin',
        defaultOnNewBots: true,
        setup(ctx) {
          handleRef = ctx.interaction('signup', (event) => {
            if (event.type === 'submit') submitted.push(event.value)
          })
          ctx.command('signup').action(async ({ session }) => {
            await handleRef?.form({
              session,
              title: '登记表',
              fields: {
                name: { type: 'text', label: '姓名', required: true },
                age: { type: 'number', label: '年龄', min: 1, max: 120, required: true },
              },
            })
          })
        },
      })

    try {
      // 无原生卡片能力 -> 纯文本模式
      const first = await startWithDataDir(dataDir, [makePlugin()], { actions: ['sendPrivate', 'sendGroup'] })
      // 非法 payload 校验
      await expect(
        handleRef?.confirm({
          target: 'virtual:10000:group:10',
          title: 'bad',
          payload: { fn: () => {} },
        }),
      ).rejects.toThrow()

      await first.mock.receive('/signup', { user: '20', group: '10' })
      await first.mock.receive('Alice', { user: '20', group: '10' })
      await first.app.stop()

      // 重启后继续填写第二项并确认提交
      const second = await startWithDataDir(dataDir, [makePlugin()], {
        actions: ['sendPrivate', 'sendGroup'],
      })
      try {
        await second.mock.receive('28', { user: '20', group: '10' })
        await second.mock.receive('确认', { user: '20', group: '10' })
        await second.app.whenIdle()
        expect(submitted).toEqual([{ name: 'Alice', age: 28 }])
      } finally {
        await second.app.stop()
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('persists Telegram and QQ Claw callback key mappings across adapter restarts via connection store', async () => {
    const kv = new Map<string, unknown>()
    const routed: InteractionInput[] = []
    const host = {
      connection: {
        id: 'conn-1',
        store: {
          get: <T>(key: string) => kv.get(key) as T | undefined,
          set: (key: string, value: unknown) => {
            kv.set(key, value)
          },
        },
        update: () => {},
      },
      logger: pino({ level: 'silent' }),
      ignoreSelf: true,
      emit: () => {},
      registerBot: () => {},
      unregisterBot: () => {},
      registerUpgrade: () => () => {},
      setBotInfo: () => {},
      whenIdle: async () => {},
      isSuperuser: () => false,
      isBotAdmin: () => false,
      prepareOutgoing: async ({ message }: { message: unknown }) => message,
      invokeApi: async (_call: unknown, execute: (args: unknown[]) => Promise<unknown>) => execute([]),
      interaction: (input: InteractionInput) => {
        routed.push(input)
        return 'handled' as const
      },
    } as unknown as AdapterHost

    const persistentCard: InteractionCard = {
      id: `asabot-${randomUUID()}`,
      version: 0,
      view: { kind: 'confirm', title: '持久审批' },
      actions: [
        { id: 'yes', label: '是' },
        { id: 'no', label: '否' },
        { id: 'cancel', label: '取消' },
      ],
      endsAt: Date.now() + 60_000,
      persistent: true,
    }

    // 1) Telegram 短键跨重启恢复
    let sentTgMarkup: { inline_keyboard: { text: string; callback_data: string }[][] } | undefined
    const fakeTgClient = {
      signal: new AbortController().signal,
      call: async () => ({}),
    } as unknown as TelegramClient
    const tg1 = new TelegramBotImpl(
      { id: 9001, is_bot: true, username: 'test_bot', first_name: 'Test' },
      host,
      fakeTgClient,
    )
    const tgSession = {
      target: { platform: 'telegram', selfId: '9001', type: 'group', id: '-1001' },
      send: async (segment: { data: { reply_markup: typeof sentTgMarkup } }) => {
        sentTgMarkup = segment.data.reply_markup
        return { messageId: '-1001:42' }
      },
    } as unknown as Session
    await tg1.interactionProvider().present(tgSession, persistentCard)
    const yesKey = sentTgMarkup?.inline_keyboard.flat().find((b) => b.text === '是')?.callback_data
    expect(yesKey).toMatch(/^asa:/)

    // 模拟重启新建 TelegramBotImpl 实例
    const tg2 = new TelegramBotImpl(
      { id: 9001, is_bot: true, username: 'test_bot', first_name: 'Test' },
      host,
      fakeTgClient,
    )
    await tg2.callback({
      id: 'cb-tg-1',
      from: { id: 777, is_bot: false, first_name: 'Alice' },
      data: yesKey,
      message: {
        message_id: 42,
        date: Math.floor(Date.now() / 1000),
        chat: { id: -1001, type: 'supergroup' },
      },
    })
    expect(routed).toContainEqual(
      expect.objectContaining({
        interactionId: persistentCard.id,
        version: 0,
        action: 'yes',
        messageId: '-1001:42',
      }),
    )

    // 2) QQ Claw 短键跨重启恢复
    let sentQQButtons: { render_data: { label: string }; action: { data: string } }[] = []
    const fakeQQClient = {
      request: async () => ({}),
    } as unknown as QQClient
    const qq1 = new QQInteractions(host, fakeQQClient, 'qq-app-1', async (_s, _e, send) => send())
    const qqSession = {
      target: { platform: 'qq_claw', selfId: 'qq-app-1', type: 'group', id: 'grp-1' },
      send: async (segment: {
        data: { keyboard: { content: { rows: { buttons: typeof sentQQButtons }[] } } }
      }) => {
        sentQQButtons = segment.data.keyboard.content.rows.flatMap((row) => row.buttons)
        return { messageId: 'group:grp-1:msg-99' }
      },
    } as unknown as Session
    await qq1.present(qqSession, persistentCard)
    const qqYesKey = sentQQButtons.find((b) => b.render_data.label === '是')?.action.data
    expect(qqYesKey).toMatch(/^asa:/)

    // 模拟重启新建 QQInteractions 实例
    const qq2 = new QQInteractions(host, fakeQQClient, 'qq-app-1', async (_s, _e, send) => send())
    await qq2.acknowledge({
      id: 'cb-qq-1',
      type: 11,
      group_openid: 'grp-1',
      group_member_openid: 'user-88',
      data: { resolved: { button_data: qqYesKey, message_id: 'msg-99' } },
    })
    expect(routed).toContainEqual(
      expect.objectContaining({
        interactionId: persistentCard.id,
        version: 0,
        action: 'yes',
        messageId: 'group:grp-1:msg-99',
      }),
    )
  })

  it('clears persisted interactions when plugin data is purged', async () => {
    let handleRef: PersistentInteractionHandle | undefined
    const plugin = definePlugin({
      name: 'purge-ui-test',
      defaultOnNewBots: true,
      setup(ctx) {
        handleRef = ctx.interaction('confirm', () => {})
      },
    })
    const t = await createTestApp({
      capabilities: { actions: ['sendPrivate', 'sendGroup', 'interaction.cards'] },
      plugins: [plugin],
    })
    try {
      const record = await handleRef?.confirm({
        target: 'virtual:10000:group:10',
        creatorUserId: '20',
        title: '待清理审批',
      })
      expect(record?.id).toMatch(/^asabot-/)
      expect(handleRef?.list({ state: 'active' })).toHaveLength(1)
      t.app.storage.purgePlugin('purge-ui-test')
      t.app.dispatcher.interactions.purgePlugin('purge-ui-test')
      expect(handleRef?.list()).toHaveLength(0)
    } finally {
      await t.dispose()
    }
  })

  it('delivers proactive private interactions to target.id instead of creatorUserId and ignores free text on native cards', async () => {
    const events: PersistentInteractionEvent[] = []
    let handleRef: PersistentInteractionHandle | undefined
    const plugin = definePlugin({
      name: 'private-and-native-text-test',
      defaultOnNewBots: true,
      setup(ctx) {
        handleRef = ctx.interaction('approval', (event) => {
          events.push(event)
        })
      },
    })
    const t = await createTestApp({
      capabilities: { actions: ['sendPrivate', 'sendGroup', 'interaction.cards'] },
      plugins: [plugin],
    })
    try {
      // P1-1: 主动私聊发给 27，创建人为 20
      const priv = await handleRef?.confirm({
        target: 'virtual:10000:private:27',
        creatorUserId: '20',
        title: '私聊审批',
      })
      const presentedPriv = t.mock.bot.actions.find(
        (item) => item.action === 'interaction.present' && item.params.interactionId === priv?.id,
      )
      expect(presentedPriv?.params.target).toMatchObject({ type: 'private', id: '27' })
      // 收件人 27 可以响应批准
      expect(
        t.app.interaction({
          interactionId: priv?.id ?? '',
          version: 0,
          action: 'yes',
          actor: { platform: 'virtual', selfId: '10000', userId: '27' },
          target: { platform: 'virtual', selfId: '10000', type: 'private', id: '27' },
          messageId: priv?.messageId,
          eventId: 'priv-approve',
        }),
      ).toBe('handled')
      await t.app.whenIdle()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ type: 'submit', value: true, actor: { userId: '27' } })

      // P1-2: 群聊原生卡片不应被自由文本 ok / 确认 误批准
      const grp = await handleRef?.confirm({
        target: 'virtual:10000:group:10',
        creatorUserId: '20',
        allowedUsers: ['20'],
        title: '群聊审批',
      })
      await t.mock.receive('ok', { user: '20', group: '10' })
      await t.mock.receive('确认', { user: '20', group: '10' })
      await t.app.whenIdle()
      expect(events).toHaveLength(1)
      expect(handleRef?.get(grp?.id ?? '')?.state).toBe('active')
    } finally {
      await t.dispose()
    }
  })

  it('supports switching component kind via ic.update() and calling handle.cancel/close inside handler without deadlocking', async () => {
    const events: PersistentInteractionEvent[] = []
    let handleRef: PersistentInteractionHandle | undefined
    const plugin = definePlugin({
      name: 'kind-switch-and-reentrant-test',
      defaultOnNewBots: true,
      setup(ctx) {
        handleRef = ctx.interaction('flow', async (event, ic) => {
          events.push(event)
          if (event.type === 'submit' && event.interaction.kind === 'confirm' && event.value === true) {
            // P1-3: confirm -> select 跨组件类型切换
            await ic.update({
              kind: 'select',
              title: '选择环境',
              options: [
                { id: 'staging', label: '预发', value: 'env-staging' },
                { id: 'prod', label: '生产', value: 'env-prod' },
              ],
            })
            return
          }
          if (event.type === 'submit' && event.interaction.kind === 'confirm' && event.value === false) {
            // P1-4: 回调内 await handle.cancel(id) 不能自死锁
            await handleRef?.cancel(event.interaction.id)
          }
        })
      },
    })
    const t = await createTestApp({
      capabilities: { actions: ['sendPrivate', 'sendGroup', 'interaction.cards'] },
      plugins: [plugin],
    })
    try {
      // 测试 confirm -> select
      const switchRecord = await handleRef?.confirm({
        target: 'virtual:10000:group:10',
        creatorUserId: '20',
        title: '第一步确认',
      })
      t.app.interaction({
        interactionId: switchRecord?.id ?? '',
        version: 0,
        action: 'yes',
        actor: { platform: 'virtual', selfId: '10000', userId: '20' },
        target: { platform: 'virtual', selfId: '10000', type: 'group', id: '10' },
        messageId: switchRecord?.messageId,
        eventId: 'switch-step-1',
      })
      await t.app.whenIdle()
      expect(handleRef?.get(switchRecord?.id ?? '')).toMatchObject({
        kind: 'select',
        version: 1,
        state: 'active',
      })
      t.app.interaction({
        interactionId: switchRecord?.id ?? '',
        version: 1,
        action: 'select',
        data: 'prod',
        actor: { platform: 'virtual', selfId: '10000', userId: '20' },
        target: { platform: 'virtual', selfId: '10000', type: 'group', id: '10' },
        messageId: switchRecord?.messageId,
        eventId: 'switch-step-2',
      })
      await t.app.whenIdle()
      expect(handleRef?.get(switchRecord?.id ?? '')?.state).toBe('completed')
      expect(events).toContainEqual(expect.objectContaining({ type: 'submit', value: 'env-prod' }))

      // 测试回调内重入 await handle.cancel(id)
      const reentrantRecord = await handleRef?.confirm({
        target: 'virtual:10000:group:10',
        creatorUserId: '20',
        title: '重入取消测试',
      })
      t.app.interaction({
        interactionId: reentrantRecord?.id ?? '',
        version: 0,
        action: 'no',
        actor: { platform: 'virtual', selfId: '10000', userId: '20' },
        target: { platform: 'virtual', selfId: '10000', type: 'group', id: '10' },
        messageId: reentrantRecord?.messageId,
        eventId: 'reentrant-cancel',
      })
      await t.app.whenIdle()
      expect(handleRef?.get(reentrantRecord?.id ?? '')?.state).toBe('cancelled')
      expect(events).toContainEqual(expect.objectContaining({ type: 'close', reason: 'cancelled' }))
    } finally {
      await t.dispose()
    }
  })

  it('allows replaying same eventId after handler error and delivers unnotified close events on restart', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'asabot-persist-retry-'))
    let shouldFail = true
    const events: PersistentInteractionEvent[] = []
    let handleRef: PersistentInteractionHandle | undefined

    const makePlugin = () =>
      definePlugin({
        name: 'retry-close-plugin',
        defaultOnNewBots: true,
        setup(ctx) {
          handleRef = ctx.interaction('reliable', (event) => {
            if (event.type === 'submit' && shouldFail) {
              shouldFail = false
              throw new Error('transient upstream failure')
            }
            events.push(event)
          })
        },
      })

    try {
      const first = await startWithDataDir(dataDir, [makePlugin()])
      const rec = await handleRef?.confirm({
        target: 'virtual:10000:group:10',
        creatorUserId: '20',
        title: '可重试审批',
      })
      const sameInput = {
        interactionId: rec?.id ?? '',
        version: 0,
        action: 'yes',
        actor: { platform: 'virtual', selfId: '10000', userId: '20' },
        target: { platform: 'virtual', selfId: '10000', type: 'group' as const, id: '10' },
        messageId: rec?.messageId,
        eventId: 'evt-retry-same-id',
      }
      // 首次处理抛错，状态保持 active，且不写入去重表
      first.app.interaction(sameInput)
      await first.app.whenIdle()
      expect(events).toHaveLength(0)
      expect(handleRef?.get(rec?.id ?? '')?.state).toBe('active')

      // 用同一 eventId 重投应成功执行并完成
      first.app.interaction(sameInput)
      await first.app.whenIdle()
      expect(events).toHaveLength(1)
      expect(handleRef?.get(rec?.id ?? '')?.state).toBe('completed')

      // 模拟关闭已写终态但 close 回调尚未通知即崩溃的记录
      const pendingClose = await handleRef?.confirm({
        target: 'virtual:10000:group:10',
        creatorUserId: '20',
        title: '未通知过期',
      })
      first.app.storage.db
        .prepare(
          "UPDATE interactions SET state = 'expired', close_reason = 'expired', close_notified = 0 WHERE id = ?",
        )
        .run(pendingClose?.id ?? '')
      await first.app.stop()

      // 重启后应补发 close(expired) 回调并将 close_notified 置为 1
      const second = await startWithDataDir(dataDir, [makePlugin()])
      try {
        await vi.waitFor(() =>
          expect(events).toContainEqual(
            expect.objectContaining({
              type: 'close',
              reason: 'expired',
              interaction: expect.objectContaining({ id: pendingClose?.id }),
            }),
          ),
        )
        const notifiedRow = second.app.storage.db
          .prepare('SELECT close_notified FROM interactions WHERE id = ?')
          .get(pendingClose?.id ?? '') as { close_notified: number } | undefined
        expect(notifiedRow?.close_notified).toBe(1)
      } finally {
        await second.app.stop()
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('keeps old version active when card update fails, enforces multiSelect min/max in forms, and binds `this` when closing QQ Claw cards', async () => {
    const submitted: unknown[] = []
    let handleRef: PersistentInteractionHandle | undefined
    const plugin = definePlugin({
      name: 'p2-fixes-test',
      defaultOnNewBots: true,
      setup(ctx) {
        handleRef = ctx.interaction('p2', (event) => {
          if (event.type === 'submit') submitted.push(event.value)
        })
      },
    })
    const t = await createTestApp({
      capabilities: { actions: ['sendPrivate', 'sendGroup', 'interaction.cards'] },
      plugins: [plugin],
    })
    try {
      // P2-6: 模拟卡片更新失败 -> 版本不递增，旧按钮仍可提交
      const menuRec = await handleRef?.menu({
        target: 'virtual:10000:group:10',
        creatorUserId: '20',
        title: '更新失败回滚测试',
        items: [
          {
            id: 'dir',
            label: '目录',
            value: undefined,
            children: [{ id: 'leaf', label: '子项', value: 'leaf-val' }],
          },
          { id: 'direct', label: '直达', value: 'direct-val' },
        ],
      })
      t.app.interaction({
        interactionId: menuRec?.id ?? '',
        version: 0,
        action: 'select',
        data: 'dir',
        actor: { platform: 'virtual', selfId: '10000', userId: '20' },
        target: { platform: 'virtual', selfId: '10000', type: 'group', id: '10' },
        messageId: menuRec?.messageId,
        eventId: 'menu-fail-update',
        updateView: async () => {
          throw new Error('network error during card update')
        },
      })
      await t.app.whenIdle()
      // 版本仍为 0
      expect(handleRef?.get(menuRec?.id ?? '')?.version).toBe(0)
      // 旧按钮（version 0）仍然可以正常提交
      t.app.interaction({
        interactionId: menuRec?.id ?? '',
        version: 0,
        action: 'select',
        data: 'direct',
        actor: { platform: 'virtual', selfId: '10000', userId: '20' },
        target: { platform: 'virtual', selfId: '10000', type: 'group', id: '10' },
        messageId: menuRec?.messageId,
        eventId: 'menu-old-btn-ok',
      })
      await t.app.whenIdle()
      expect(submitted).toContainEqual({ value: 'direct-val', path: ['直达'] })

      // P2-7: 持久表单 multiSelect 保留 min / max 约束
      const formRec = await handleRef?.form({
        target: 'virtual:10000:group:10',
        creatorUserId: '20',
        title: '技能选择',
        fields: {
          tags: {
            type: 'multiSelect',
            label: '标签',
            required: true,
            min: 2,
            max: 3,
            options: [
              { id: 'a', label: 'A', value: 'A' },
              { id: 'b', label: 'B', value: 'B' },
              { id: 'c', label: 'C', value: 'C' },
            ],
          },
        },
      })
      // 只选 1 项应被拒绝并要求重填（version 0 -> 1）
      t.app.interaction({
        interactionId: formRec?.id ?? '',
        version: 0,
        action: 'submit',
        data: { tags: ['a'] },
        actor: { platform: 'virtual', selfId: '10000', userId: '20' },
        target: { platform: 'virtual', selfId: '10000', type: 'group', id: '10' },
        messageId: formRec?.messageId,
        eventId: 'form-too-few',
      })
      await t.app.whenIdle()
      expect(handleRef?.get(formRec?.id ?? '')).toMatchObject({ state: 'active', version: 1 })
      // 选 2 项才允许提交
      t.app.interaction({
        interactionId: formRec?.id ?? '',
        version: 1,
        action: 'submit',
        data: { tags: ['a', 'b'] },
        actor: { platform: 'virtual', selfId: '10000', userId: '20' },
        target: { platform: 'virtual', selfId: '10000', type: 'group', id: '10' },
        messageId: formRec?.messageId,
        eventId: 'form-valid-count',
      })
      await t.app.whenIdle()
      expect(handleRef?.get(formRec?.id ?? '')?.state).toBe('completed')
      expect(submitted).toContainEqual({ tags: ['A', 'B'] })

      // P2-8: QQInteractions.close() 通过 closeVisual 路径调用时正确绑定 `this` 并清理持久化存储
      const kv = new Map<string, unknown>()
      const qqHost = {
        connection: {
          id: 'qq-conn-close',
          store: {
            get: <T>(key: string) => kv.get(key) as T | undefined,
            set: (key: string, value: unknown) => {
              kv.set(key, value)
            },
          },
          update: () => {},
        },
        logger: pino({ level: 'silent' }),
        ignoreSelf: true,
        emit: () => {},
        registerBot: () => {},
        unregisterBot: () => {},
        registerUpgrade: () => () => {},
        setBotInfo: () => {},
        whenIdle: async () => {},
        isSuperuser: () => false,
        isBotAdmin: () => false,
        prepareOutgoing: async ({ message }: { message: unknown }) => message,
        invokeApi: async (_call: unknown, execute: (args: unknown[]) => Promise<unknown>) => execute([]),
      } as unknown as AdapterHost
      const qqProvider = new QQInteractions(
        qqHost,
        { request: async () => ({}) } as unknown as QQClient,
        'qq-close-bot',
        async (_s, _e, send) => send(),
      )
      const qqBot = {
        platform: 'qq_claw',
        selfId: 'qq-close-bot',
        status: 'online' as const,
        capabilities: {
          segments: ['text', 'qq_claw:keyboard'],
          textStyles: [],
          actions: ['sendGroup', 'interaction.cards'],
        },
        sendPrivate: async () => ({ messageId: 'private:u1:m1' }),
        sendGroup: async () => ({ messageId: 'group:g1:m1' }),
        sendForward: async () => ({ messageId: 'fwd:1' }),
        getForward: async () => [],
        deleteMessage: async () => {},
        getMessage: async () => {
          throw new Error('unused')
        },
        getSelf: async () => ({ userId: 'qq-close-bot', nickname: 'QQ' }),
        getGroupList: async () => [],
        getGroupMember: async () => {
          throw new Error('unused')
        },
        getGroupMembers: async () => [],
        muteMember: async () => {},
        kickMember: async () => {},
        setMemberCard: async () => {},
        getFriendList: async () => [],
        call: async () => ({}),
        interactionProvider: () => qqProvider,
      }
      t.app.registerBot(qqBot)
      const qqRec = await handleRef?.confirm({
        target: 'qq_claw:qq-close-bot:group:g1',
        creatorUserId: 'u1',
        title: 'QQ 关闭绑定测试',
      })
      expect((kv.get('qq-claw:interactions') as unknown[])?.length).toBe(1)
      await handleRef?.cancel(qqRec?.id ?? '')
      expect((kv.get('qq-claw:interactions') as unknown[])?.length).toBe(0)
    } finally {
      await t.dispose()
    }
  })
})
