import { describe, expect, it, vi } from 'vitest'
import { definePlugin, plainText } from '../src/index.ts'
import { createTestApp } from '../src/testing/index.ts'

describe('cross-platform interactions', () => {
  it('keeps unrelated commands out of a textual choice and returns its typed business value', async () => {
    const results: unknown[] = []
    let failure: unknown
    const plugin = definePlugin({
      name: 'text-choice-test',
      defaultOnNewBots: true,
      setup(ctx) {
        ctx.command('choose').action(async ({ session }) => {
          try {
            const result = await session.ui.select({
              title: '选择时段',
              options: [
                { id: 'am', label: '上午场', value: 9 },
                { id: 'pm', label: '下午场', value: 14 },
              ],
            })
            results.push(result)
            if (result.status === 'submitted') await session.reply(`已选择 ${result.value} 点`)
          } catch (error) {
            failure = error
          }
        })
      },
    })
    const t = await createTestApp({ plugins: [plugin] })
    try {
      await t.mock.receive('/choose', { user: '20', group: '10' })
      await vi.waitFor(() =>
        expect(t.mock.bot.sends.some((send) => plainText(send.message).includes('1. 上午场'))).toBe(true),
      )
      const help = await t.mock.receive('/help', { user: '20', group: '10' })
      expect(help.map((send) => plainText(send.message))).toEqual([expect.stringContaining('可用命令')])
      await t.mock.receive('2', { user: '20', group: '10' })
      await vi.waitFor(() => expect(results).toHaveLength(1))
      expect(failure).toBeUndefined()
      expect(results).toMatchObject([
        {
          status: 'submitted',
          value: 14,
          actor: { platform: 'virtual', selfId: '10000', userId: '20' },
        },
      ])
      expect(t.mock.bot.sends.map((send) => plainText(send.message))).toContain('已选择 14 点')
    } finally {
      await t.dispose()
    }
  })

  it('renders a native form, validates field types and reports the actual submitter', async () => {
    let submitted: unknown
    const plugin = definePlugin({
      name: 'native-form-test',
      defaultOnNewBots: true,
      setup(ctx) {
        ctx.on('message', async (session) => {
          if (session.text !== 'form') return
          const result = await session.ui.form({
            title: '报名',
            allowedUsers: ['20', '21'],
            fields: {
              name: { type: 'text', label: '姓名', required: true },
              seats: { type: 'number', label: '人数', min: 1, max: 8, required: true },
            },
          })
          submitted = result
          if (result.status === 'submitted')
            await session.reply(`${result.value.name}：${result.value.seats}`)
        })
      },
    })
    const t = await createTestApp({
      capabilities: { actions: ['sendPrivate', 'sendGroup', 'interaction.cards'] },
      plugins: [plugin],
    })
    try {
      const handling = t.mock.receive('form', { user: '20', group: '10' })
      await vi.waitFor(() =>
        expect(t.mock.bot.actions.some((item) => item.action === 'interaction.present')).toBe(true),
      )
      const card = t.mock.bot.actions.find((item) => item.action === 'interaction.present')?.params.card as {
        id: string
        view: { kind: string }
      }
      expect(card.view.kind).toBe('form')
      await t.mock.submit(card.id, { name: 'Ada', seats: '3' }, { user: '21' })
      await handling
      expect(submitted).toMatchObject({
        status: 'submitted',
        value: { name: 'Ada', seats: 3 },
        actor: { userId: '21' },
      })
      expect(t.mock.bot.sends.map((send) => plainText(send.message))).toContain('Ada：3')
    } finally {
      await t.dispose()
    }
  })

  it('keeps a text poll alive after its creator returns and routes votes by code', async () => {
    const handles: {
      snapshot(): { code: string; counts: readonly { id: string; count: number }[] }
      close(): Promise<{ closed: boolean }>
    }[] = []
    const plugin = definePlugin({
      name: 'text-poll-test',
      defaultOnNewBots: true,
      setup(ctx) {
        ctx.on('message', async (session) => {
          if (session.text !== 'poll') return
          const handle = await session.ui.poll({
            title: '午餐选择',
            options: [
              { id: 'noodles', label: '面', value: '面' },
              { id: 'rice', label: '饭', value: '饭' },
            ],
            allowChange: true,
            timeout: '2m',
          })
          handles.push(handle)
        })
      },
    })
    const t = await createTestApp({ plugins: [plugin] })
    try {
      await t.mock.receive('poll', { user: '20', group: '10' })
      const handle = handles[0]
      expect(handle).toBeDefined()
      const code = handle?.snapshot().code
      expect(code).toHaveLength(8)
      await t.mock.receive(`投票 ${code} 1`, { user: '21', group: '10' })
      await t.mock.receive(`投票 ${code} 2`, { user: '21', group: '10' })
      expect(handle?.snapshot().counts).toEqual([
        { id: 'noodles', label: '面', count: 0 },
        { id: 'rice', label: '饭', count: 1 },
      ])
      await expect(handle?.close()).resolves.toMatchObject({ closed: true })
    } finally {
      await t.dispose()
    }
  })

  it('keeps valid form fields and reopens only fields with validation errors', async () => {
    let result: unknown
    const plugin = definePlugin({
      name: 'native-form-retry-test',
      defaultOnNewBots: true,
      setup(ctx) {
        ctx.on('message', async (session) => {
          if (session.text !== 'retry-form') return
          result = await session.ui.form({
            title: '报名',
            fields: {
              name: { type: 'text', label: '姓名', required: true },
              seats: { type: 'number', label: '人数', min: 1, max: 8, required: true },
            },
          })
        })
      },
    })
    const t = await createTestApp({
      capabilities: { actions: ['sendPrivate', 'sendGroup', 'interaction.cards'] },
      plugins: [plugin],
    })
    try {
      await t.mock.receive('retry-form', { user: '20', group: '10' })
      const card = t.mock.bot.actions.find((item) => item.action === 'interaction.present')?.params.card as {
        id: string
        view: { kind: string }
      }
      expect(card.view.kind).toBe('form')
      await t.mock.submit(card.id, { name: 'Ada', seats: '0' }, { user: '20' })
      const update = t.mock.bot.actions.filter((item) => item.action === 'interaction.update').at(-1)?.params
        .card as { view: { fields: { name: string; disabled?: boolean; error?: string }[] } }
      expect(update.view.fields).toEqual([
        expect.objectContaining({ name: 'name', disabled: true, displayValue: 'Ada' }),
        expect.objectContaining({ name: 'seats', error: '人数不能小于 1' }),
      ])
      await t.mock.submit(card.id, { seats: '3' }, { user: '20' })
      expect(result).toMatchObject({
        status: 'submitted',
        value: { name: 'Ada', seats: 3 },
      })
    } finally {
      await t.dispose()
    }
  })

  it('paginates back to the initial undefined cursor on native cards', async () => {
    let result: unknown
    const cursors: (string | undefined)[] = []
    const plugin = definePlugin({
      name: 'native-pagination-test',
      defaultOnNewBots: true,
      setup(ctx) {
        ctx.on('message', async (session) => {
          if (session.text !== 'pages') return
          result = await session.ui.paginate<number, string>({
            title: '选择页面',
            async load(cursor) {
              cursors.push(cursor)
              return cursor === undefined
                ? { items: [{ id: 'first', label: '第一页', value: 1 }], nextCursor: 'second' }
                : { items: [{ id: 'second', label: '第二页', value: 2 }] }
            },
          })
        })
      },
    })
    const t = await createTestApp({
      capabilities: { actions: ['sendPrivate', 'sendGroup', 'interaction.cards'] },
      plugins: [plugin],
    })
    try {
      await t.mock.receive('pages', { user: '20', group: '10' })
      const card = t.mock.bot.actions.find((item) => item.action === 'interaction.present')?.params.card as {
        id: string
      }
      await t.mock.click(card.id, 'next')
      await t.mock.click(card.id, 'select', 'first', { version: 0 })
      expect(result).toBeUndefined()
      await t.mock.click(card.id, 'previous')
      await t.mock.click(card.id, 'next')
      await t.mock.click(card.id, 'select', 'second')
      expect(result).toMatchObject({ status: 'submitted', value: 2 })
      expect(cursors).toEqual([undefined, 'second', undefined, 'second'])
    } finally {
      await t.dispose()
    }
  })

  it('accepts concurrent poll votes from the same card version and closes once', async () => {
    const handles: {
      interactionId: string
      snapshot(): { closed: boolean; counts: readonly { id: string; count: number }[] }
      close(): Promise<{ closed: boolean }>
    }[] = []
    const plugin = definePlugin({
      name: 'native-poll-race-test',
      defaultOnNewBots: true,
      setup(ctx) {
        ctx.on('message', async (session) => {
          if (session.text !== 'native-poll') return
          handles.push(
            await session.ui.poll({
              title: '午餐',
              options: [
                { id: 'noodles', label: '面', value: '面' },
                { id: 'rice', label: '饭', value: '饭' },
              ],
              multiple: false,
              allowChange: true,
              timeout: '1m',
            }),
          )
        })
      },
    })
    const t = await createTestApp({
      capabilities: { actions: ['sendPrivate', 'sendGroup', 'interaction.cards'] },
      plugins: [plugin],
    })
    try {
      await t.mock.receive('native-poll', { user: '20', group: '10' })
      const handle = handles[0]
      const card = t.mock.bot.actions.find((item) => item.action === 'interaction.present')?.params.card as {
        id: string
        version: number
      }
      await Promise.all([
        t.mock.click(card.id, 'vote', ['noodles'], { user: '21', version: card.version }),
        t.mock.click(card.id, 'vote', ['rice'], { user: '22', version: card.version }),
      ])
      expect(handle?.snapshot().counts).toEqual([
        { id: 'noodles', label: '面', count: 1 },
        { id: 'rice', label: '饭', count: 1 },
      ])
      await t.mock.click(card.id, 'vote', ['rice'], { user: '21', version: card.version })
      expect(handle?.snapshot().counts).toEqual([
        { id: 'noodles', label: '面', count: 0 },
        { id: 'rice', label: '饭', count: 2 },
      ])
      expect(handle?.snapshot().closed).toBe(false)
      await Promise.all(
        Array.from({ length: 18 }, (_, index) =>
          t.mock.click(card.id, 'vote', ['rice'], { user: String(index + 23), eventId: `v-${index}` }),
        ),
      )
      await t.mock.click(card.id, 'vote', ['noodles'], { user: '23', eventId: 'v-0' })
      expect(handle?.snapshot().counts).toMatchObject([{ count: 0 }, { count: 20 }])
      await expect(handle?.close()).resolves.toMatchObject({ closed: true })
    } finally {
      await t.dispose()
    }
  })

  it('returns replaced and expired terminal states and releases idle tracking', async () => {
    const results: unknown[] = []
    const plugin = definePlugin({
      name: 'interaction-lifecycle-test',
      defaultOnNewBots: true,
      setup(ctx) {
        ctx.on('message', async (session) => {
          if (session.text === 'ask-one') results.push(await session.ui.confirm({ title: '第一题' }))
          if (session.text === 'ask-two') results.push(await session.ui.confirm({ title: '第二题' }))
          if (session.text === 'ask-short')
            results.push(await session.ui.confirm({ title: '短时限', timeout: '20ms' }))
        })
      },
    })
    const t = await createTestApp({
      capabilities: { actions: ['sendPrivate', 'sendGroup', 'interaction.cards'] },
      plugins: [plugin],
    })
    try {
      await t.mock.receive('ask-one', { user: '20', group: '10' })
      await t.mock.receive('ask-two', { user: '20', group: '10' })
      expect(results).toContainEqual(expect.objectContaining({ status: 'replaced' }))
      const card = t.mock.bot.actions.filter((item) => item.action === 'interaction.present').at(-1)?.params
        .card as { id: string }
      await t.mock.click(card.id, 'yes')
      await t.mock.receive('ask-short', { user: '20', group: '10' })
      await vi.waitFor(() => expect(results).toContainEqual(expect.objectContaining({ status: 'expired' })))
      await t.app.whenIdle()
      expect(results).toContainEqual(expect.objectContaining({ status: 'expired' }))
    } finally {
      await t.dispose()
    }
  })

  it('confirms a single respondent’s edited text form with defaults and backtracking', async () => {
    let result: unknown
    const plugin = definePlugin({
      name: 'form-text',
      defaultOnNewBots: true,
      setup(ctx) {
        ctx.command('form').action(async ({ session }) => {
          result = await session.ui.form({
            title: '报名',
            allowedUsers: ['20', '21'],
            fields: {
              name: { type: 'text', label: '姓名', required: true },
              seats: { type: 'number', label: '人数', min: 1, defaultValue: 1 },
              note: { type: 'text', label: '备注' },
            },
          })
        })
      },
    })
    const t = await createTestApp({ plugins: [plugin] })
    try {
      const send = (text: string, user = '20') => t.mock.receive(text, { user, group: '10' })
      await send('/form')
      await send('Ada')
      await send('9', '21')
      for (const answer of ['跳过', '上一项', '2', '跳过', '修改 1', 'Alice', '确认']) await send(answer)
      expect(result).toMatchObject({
        status: 'submitted',
        actor: { userId: '20' },
        value: { name: 'Alice', seats: 2, note: undefined },
      })
    } finally {
      await t.dispose()
    }
  })
})
