import { describe, expect, it } from 'vitest'
import { definePlugin, ProgressClosedError, plainText, seg, UnsupportedError } from '../src/index.ts'
import { createTestApp } from '../src/testing/index.ts'

const progressCapabilities = {
  actions: ['sendPrivate', 'sendGroup', 'progress.stream'],
}

describe('progressive replies', () => {
  it('batches stream deltas and delivers one final message on the virtual stream transport', async () => {
    let messageId = ''
    const progress = definePlugin({
      name: 'progress-stream-test',
      setup(ctx) {
        ctx.on('message', async (session) => {
          const result = await session.stream(
            (async function* () {
              yield '识别'
              yield '中'
              yield '，'
              yield '请稍候'
            })(),
            { minInterval: 0 },
          )
          messageId = result.messageId
        })
      },
    })
    const t = await createTestApp({ capabilities: progressCapabilities, plugins: [progress] })
    try {
      const replies = await t.say('开始识图')
      expect(messageId).toBeTruthy()
      expect(replies.map((reply) => (typeof reply === 'string' ? reply : plainText(reply)))).toEqual([
        '识别中，请稍候',
      ])
      expect(t.mock.bot.actions.map(({ action }) => action)).toContain('progress.update')
      expect(t.mock.bot.actions.map(({ action }) => action)).toContain('progress.finish')
    } finally {
      await t.dispose()
    }
  })

  it('uses the normal send path when an enabled outgoing hook cannot inspect updates', async () => {
    let mode = ''
    const policy = definePlugin({
      name: 'progress-policy-test',
      setup(ctx) {
        ctx.beforeSend(({ message }) => [seg.text(`审核后：${plainText(message)}`)])
      },
    })
    const progress = definePlugin({
      name: 'progress-final-test',
      setup(ctx) {
        ctx.on('message', async (session) => {
          const handle = await session.progress(undefined, { minInterval: 0 })
          mode = handle.mode
          await handle.append('已核对')
          await handle.finish()
        })
      },
    })
    const t = await createTestApp({
      capabilities: progressCapabilities,
      plugins: [policy, progress],
    })
    try {
      const replies = await t.say('开始检查')
      expect(mode).toBe('final')
      expect(replies.map((reply) => (typeof reply === 'string' ? reply : plainText(reply)))).toEqual([
        '审核后：已核对',
      ])
      expect(t.mock.bot.actions).toHaveLength(0)
    } finally {
      await t.dispose()
    }
  })

  it('falls back before the first frame when the native route explicitly rejects support', async () => {
    let mode = ''
    const unsupported = definePlugin({
      name: 'progress-unsupported-test',
      defaultOnNewBots: true,
      setup(ctx) {
        ctx.interceptApi(async (call, next) => {
          if (call.method === 'progress.update')
            throw new UnsupportedError(call.bot.platform, 'progress.update')
          return next()
        })
      },
    })
    const progress = definePlugin({
      name: 'progress-unsupported-handler-test',
      defaultOnNewBots: true,
      setup(ctx) {
        ctx.on('message', async (session) => {
          const handle = await session.progress(undefined, { minInterval: 0 })
          await handle.update('原生通道拒绝了更新')
          mode = handle.mode
          await handle.finish('最终正文')
        })
      },
    })
    const t = await createTestApp({
      capabilities: progressCapabilities,
      plugins: [unsupported, progress],
    })
    try {
      const replies = await t.say('开始')
      expect(mode).toBe('final')
      expect(replies.map((reply) => (typeof reply === 'string' ? reply : plainText(reply)))).toEqual([
        '最终正文',
      ])
      expect(t.mock.bot.actions.map(({ action }) => action)).toContain('progress.cancel')
    } finally {
      await t.dispose()
    }
  })

  it('settles a queued update when finish supersedes its snapshot', async () => {
    const progress = definePlugin({
      name: 'progress-finish-race-test',
      setup(ctx) {
        ctx.on('message', async (session) => {
          const handle = await session.progress('正在工作', { minInterval: 200 })
          const update = handle.update('中间状态')
          await handle.finish('最终结果')
          await update
        })
      },
    })
    const t = await createTestApp({ capabilities: progressCapabilities, plugins: [progress] })
    try {
      const replies = await t.say('开始工作')
      expect(replies.map((reply) => (typeof reply === 'string' ? reply : plainText(reply)))).toEqual([
        '最终结果',
      ])
      expect(t.mock.bot.actions.map(({ action }) => action)).toEqual(['progress.update', 'progress.finish'])
    } finally {
      await t.dispose()
    }
  })

  it('closes the transport and source iterator when an upstream stream fails', async () => {
    let sourceClosed = false
    let sourceError: unknown
    const progress = definePlugin({
      name: 'progress-stream-failure-test',
      setup(ctx) {
        ctx.on('message', async (session) => {
          try {
            await session.stream(
              (async function* () {
                try {
                  yield '部分结果'
                  throw new Error('model stream failed')
                } finally {
                  sourceClosed = true
                }
              })(),
              { minInterval: 0 },
            )
          } catch (error) {
            sourceError = error
          }
        })
      },
    })
    const t = await createTestApp({ capabilities: progressCapabilities, plugins: [progress] })
    try {
      await t.say('开始生成')
      expect(sourceClosed).toBe(true)
      expect(sourceError).toEqual(new Error('model stream failed'))
      expect(t.mock.bot.actions.map(({ action }) => action)).toContain('progress.cancel')
    } finally {
      await t.dispose()
    }
  })

  it('releases an unfinished reply when its handler returns', async () => {
    const progress = definePlugin({
      name: 'progress-handler-cleanup-test',
      setup(ctx) {
        ctx.on('message', async (session) => {
          await session.progress('处理中', { minInterval: 0 })
        })
      },
    })
    const t = await createTestApp({ capabilities: progressCapabilities, plugins: [progress] })
    try {
      await t.say('开始处理')
      expect(t.mock.bot.actions.map(({ action }) => action)).toEqual(['progress.update', 'progress.cancel'])
    } finally {
      await t.dispose()
    }
  })

  it('rejects updates after the final delivery with a typed closed-state error', async () => {
    let closedError: unknown
    const progress = definePlugin({
      name: 'progress-closed-state-test',
      setup(ctx) {
        ctx.on('message', async (session) => {
          const handle = await session.progress(undefined, { minInterval: 0 })
          await handle.finish('已完成')
          try {
            await handle.update('迟到的更新')
          } catch (error) {
            closedError = error
          }
        })
      },
    })
    const t = await createTestApp({ capabilities: progressCapabilities, plugins: [progress] })
    try {
      await t.say('开始')
      expect(closedError).toBeInstanceOf(ProgressClosedError)
    } finally {
      await t.dispose()
    }
  })
})
